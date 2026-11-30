import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";
import { exportArchive } from "./migration-capacity.fixture.mjs";

const cli = fileURLToPath(new URL("../../../tools/migration/export_legacy.py", import.meta.url));

async function verifyRoundTrip(t, taskCount) {
  const scratch = await mkdtempDisposable(join(tmpdir(), "klaxon-migration-capacity-"));
  try {
    const atLimit = await exportArchive(scratch.path, 1000, taskCount, 512 * 1024);
    const overLimit = await exportArchive(scratch.path, 1001, taskCount);
    await withLocalProvider(async ({ url, adminKey }) => {
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "capacity-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const client = new ConvexHttpClient(url, { logger: false });
      const login = await client.mutation("auth:signInWithUsernamePassword", credentials);
      assert.equal(login.status, "complete");
      client.setAuth(login.tokens.accessToken);
      try {
        const home = await client.mutation("workspaces:ensurePersonal", {});
        const workspaces = () => client.query("workspaces:list", { paginationOpts: { numItems: 3, cursor: null } });
        const before = await workspaces();
        const args = { workspaceId: home._id, operationId: randomUUID(), timezone: "UTC" };
        await assert.rejects(client.mutation("imports:rehearse", { ...args, ...overLimit }), /LEGACY_IMPORT_LIMIT/);
        assert.deepEqual(await workspaces(), before);
        const imported = await client.mutation("imports:rehearse", { ...args, ...atLimit });
        assert.deepEqual(await client.mutation("imports:rehearse", { ...args, ...atLimit }), imported);
        const after = await workspaces();
        assert.equal(after.isDone, true);
        assert.equal(after.page.length, before.page.length + 1);
        const target = after.page.find(workspace => workspace.publicId === imported.workspacePublicId);
        assert.ok(target);
        const summary = await client.query("imports:reviewSummary", { workspaceId: target._id });
        assert.equal(summary.publicId, imported.runPublicId);
        assert.equal(summary.state, "verified");
        assert.equal(summary.counts.reduce((total, kind) => total + kind.imported, 0), 1000);
        const { archive } = await client.query("backups:exportWorkspace", { workspaceId: target._id });
        const { payload } = JSON.parse(archive);
        assert.equal(payload.tasks.length, taskCount);
        assert.equal(payload.taskSteps.length, taskCount * 2);
        const portableBytes = Buffer.byteLength(archive);
        assert.ok(portableBytes <= 640 * 1024);
        if (!taskCount) assert.ok(portableBytes > 512 * 1024);
        t.diagnostic(`Portable backup: ${portableBytes} UTF-8 bytes for 1000 imported records`);
        const copy = await client.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
        assert.notEqual(copy.workspaceId, target._id);
        const restored = await client.query("backups:exportWorkspace", { workspaceId: copy.workspaceId });
        assert.equal(restored.archive, archive);
        const file = join(scratch.path, "restored.json");
        await writeFile(file, restored.archive, "utf8");
        execFileSync("python", ["-B", cli, "compare", "--output", join(scratch.path, "export-1000"),
          "--backup", file, "--timezone", "UTC"], { windowsHide: true });
      } finally {
        await client.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
      }
    }, 3592);
  } finally {
    await scratch.remove();
  }
}

for (const taskCount of [0, 249]) {
  test(`an export at both limits with ${taskCount} tasks restores and matches its source`,
    { timeout: 240_000 }, t => verifyRoundTrip(t, taskCount));
}

test("a capture occupying nearly the full staged upload fits a destination document", { timeout: 120_000 }, async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), "klaxon-migration-long-capture-"));
  try {
    const files = await exportArchive(scratch.path, 2, 0, 1024 * 1024);
    const [capture] = JSON.parse(files.projection).records.captures;
    assert.ok(Buffer.byteLength(capture.body) > 1020 * 1024);
    await withLocalProvider(async ({ url, adminKey }) => {
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "long-capture-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const client = new ConvexHttpClient(url, { logger: false });
      const login = await client.mutation("auth:signInWithUsernamePassword", credentials);
      client.setAuth(login.tokens.accessToken);
      const { _id: workspaceId } = await client.mutation("workspaces:ensurePersonal", {});
      const request = { workspaceId, operationId: randomUUID() };
      const job = await client.mutation("imports:beginRehearsal", { ...request, ...files, timezone: "UTC" });
      assert.equal(job.totalBatches, 1);
      const done = await client.mutation("imports:continueRehearsal", { ...request, expectedBatch: 0 });
      assert.ok(done.complete);
      const target = await client.query("workspaces:getOwned", { publicId: done.workspacePublicId });
      const { archive } = await client.query("backups:exportWorkspace", { workspaceId: target._id });
      const [saved] = JSON.parse(archive).payload.captures;
      assert.equal(saved.publicId, capture.publicId);
      assert.ok(saved.body === capture.body, "the complete capture survived staging and materialization");
    }, 3632);
  } finally {
    await scratch.remove();
  }
});
