import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

const maxBytes = 1_310_720;

function encode(payload) {
  const canonical = JSON.stringify(payload, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const checksum = createHash("sha256").update(canonical).digest("hex");
  return `{"format":"klaxon.workspace","version":1,"checksum":"${checksum}","payload":${canonical}}`;
}

function fillArchive(payload) {
  const version = { revision: 1, createdAt: 1, updatedAt: 2 };
  payload.lanes.push({ ...version, publicId: "lane", rank: 0, isDefault: true, name: "Review" });
  for (let i = 0; i < 499; i++) {
    const taskId = "task-" + i;
    payload.tasks.push({ ...version, publicId: taskId, title: "Review edit " + i,
      laneId: "lane", status: "ready", priority: "normal", rank: i });
    payload.taskSteps.push({ ...version, publicId: "step-" + String(i).padStart(3, "0"),
      taskId, title: "Check edit " + i, rank: 0, completed: false });
  }
  for (let i = 0; i < 1001; i++) {
    payload.captures.push({ ...version, publicId: "capture-" + String(i).padStart(4, "0"),
      body: "Synthetic note 日本語", tags: [], source: { kind: "legacy", source: "thoughts" } });
  }
  const padding = maxBytes - Buffer.byteLength(encode(payload));
  assert.ok(padding > 0);
  const each = Math.floor(padding / payload.captures.length);
  payload.captures.forEach((capture, i) => {
    capture.body += "x".repeat(each + Number(i < padding % payload.captures.length));
  });
  const archive = encode(payload);
  assert.equal(Buffer.byteLength(archive), maxBytes);
  return archive;
}

test("2,000 linked portable rows at the UTF-8 byte limit restore and re-export intact", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "portable-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const client = new ConvexHttpClient(url, { logger: false });
    const login = await client.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(login.status, "complete");
    client.setAuth(login.tokens.accessToken);
    try {
      const home = await client.mutation("workspaces:ensurePersonal", {});
      const read = async workspaceId => (await client.query("backups:exportWorkspace", { workspaceId })).archive;
      const initial = await read(home._id);
      const payload = JSON.parse(initial).payload;
      const archive = fillArchive(payload);
      const restore = (value, operationId = randomUUID()) =>
        client.mutation("backups:restoreWorkspace", { archive: value, operationId });
      const list = () => client.query("workspaces:list", { paginationOpts: { numItems: 5, cursor: null } });
      const before = await list();
      await assert.rejects(restore(archive + " "), /BACKUP_LIMIT/);
      payload.captures[0].body = "";
      payload.captures.push({ ...payload.captures[0], publicId: "extra" });
      const tooManyRows = encode(payload);
      assert.ok(Buffer.byteLength(tooManyRows) <= maxBytes);
      await assert.rejects(restore(tooManyRows), /BACKUP_LIMIT/);
      const largeRow = JSON.parse(initial).payload;
      largeRow.captures.push({ ...payload.captures[0], body: "x".repeat(1024 * 1024) });
      const oversizedDocument = encode(largeRow);
      assert.ok(Buffer.byteLength(oversizedDocument) < maxBytes);
      await assert.rejects(restore(oversizedDocument), /BACKUP_LIMIT/);
      assert.deepEqual(await list(), before);
      const operationId = randomUUID();
      const first = await restore(archive, operationId);
      assert.deepEqual(await restore(archive, operationId), first);
      const exported = await read(first.workspaceId);
      assert.equal(exported, archive);
      const second = await restore(exported);
      assert.notEqual(second.workspaceId, first.workspaceId);
      assert.equal(await read(second.workspaceId), archive);
      assert.equal(await read(home._id), initial);
      assert.equal((await list()).page.length, before.page.length + 2);
    } finally {
      await client.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
    }
  }, 3618);
});
