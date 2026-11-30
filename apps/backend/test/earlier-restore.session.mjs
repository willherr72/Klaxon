import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("a planning-only reader pages past a long task ID from a restored portable archive", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "earlier-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    try {
      const source = await owner.mutation("workspaces:ensurePersonal", {});
      const plannedDate = "2028-03-11";
      const beforeDate = "2028-03-12";
      for (const [publicId, title] of [["a-import", "Imported inspection"], ["z-tail", "Final inspection"]]) {
        await owner.mutation("tasks:apply", { workspaceId: source._id, operationId: randomUUID(),
          command: { kind: "task.create", publicId, title, status: "ready", plannedDate } });
      }
      const original = await owner.query("backups:exportWorkspace", { workspaceId: source._id });
      const archive = JSON.parse(original.archive);
      // The exporter emits canonical key order. Only replace the first ID, retaining that order.
      const importedId = "a-" + '過"'.repeat(9000);
      const imported = archive.payload.tasks.find(task => task.publicId === "a-import");
      imported.publicId = importedId;
      archive.checksum = createHash("sha256").update(JSON.stringify(archive.payload)).digest("hex");
      const copy = await owner.mutation("backups:restoreWorkspace", { archive: JSON.stringify(archive), operationId: randomUUID() });
      const restored = await owner.query("backups:exportWorkspace", { workspaceId: copy.workspaceId });
      assert.equal(JSON.parse(restored.archive).checksum, archive.checksum);
      const token = "klx_" + randomBytes(32).toString("hex");
      const grant = await owner.mutation("agentCredentials:issue", { workspaceId: copy.workspaceId,
        label: "Synthetic planning reader", scopes: ["planning:read"], expiresAt: Date.now() + 60_000,
        tokenHash: createHash("sha256").update(token).digest("hex") });
      try {
        const page = cursor => fetch(new URL("/api/v1/planning/earlier-tasks", siteUrl), { method: "POST",
          redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ workspacePublicId: copy.workspacePublicId, beforeDate, limit: 1, cursor }) });
        const first = await page();
        assert.equal(first.status, 200);
        const { items, nextCursor } = await first.json();
        assert.equal(items.length, 1);
        assert.equal(items[0].publicId, importedId);
        assert.equal(items[0].revision, imported.revision);
        assert.equal(typeof nextCursor, "string");
        const originalCursor = JSON.stringify(["earlier-v1", copy.workspacePublicId, beforeDate,
          plannedDate, imported.rank, importedId]);
        assert.equal((await page(originalCursor)).status, 413);
        const second = await page(nextCursor);
        assert.equal(second.status, 200);
        assert.deepEqual(await second.json(), { items: [{ publicId: "z-tail", title: "Final inspection",
          plannedDate, status: "ready", revision: 1 }], nextCursor: null });
      } finally {
        await owner.mutation("agentCredentials:revoke", { workspaceId: copy.workspaceId, publicId: grant.publicId });
      }
    } finally {
      await owner.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
    }
  }, 3574);
});
