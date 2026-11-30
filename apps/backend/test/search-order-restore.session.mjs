import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("restore order breaks tied day-note, task and capture search results", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "search-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    try {
      const home = await owner.mutation("workspaces:ensurePersonal", {});
      const { archive } = await owner.query("backups:exportWorkspace", { workspaceId: home._id });
      const backup = JSON.parse(archive);
      // The export and these records have canonical (alphabetical) keys.
      const notes = Array.from({ length: 13 }, (_, index) => {
        const localDate = "2028-03-" + String(index + 1).padStart(2, "0");
        return { body: "inspection", createdAt: 1, localDate, publicId: "note-" + localDate, revision: 1, updatedAt: 1 };
      });
      const tasks = ["ready", "done"].map((status, i) => ({
        createdAt: 1, description: i === 0 ? "survey amber" : "survey ivory", priority: "normal",
        publicId: "task-" + status, rank: i, revision: 1, status, title: "inspection", updatedAt: 1,
      }));
      const captures = ["inspection amber", "inspection ivory"].map((body, i) => ({
        body, createdAt: i + 1, publicId: "capture-" + i, revision: 1, tags: [], updatedAt: i + 1,
      }));
      for (const reverse of [false, true]) {
        const ordered = rows => reverse ? rows.toReversed() : rows;
        backup.payload.dayNotes = ordered(notes);
        backup.payload.tasks = ordered(tasks);
        backup.payload.captures = ordered(captures);
        backup.checksum = createHash("sha256").update(JSON.stringify(backup.payload)).digest("hex");
        const { workspaceId } = await owner.mutation("backups:restoreWorkspace", {
          archive: JSON.stringify(backup), operationId: randomUUID(),
        });
        const exported = await owner.query("backups:exportWorkspace", { workspaceId });
        assert.deepEqual(JSON.parse(exported.archive).payload, backup.payload);
        const hits = await owner.query("organization:search", { workspaceId, text: "inspection" });
        assert.equal(hits.partial, true);
        const newestFirst = rows => ordered(rows).toReversed();
        assert.deepEqual(hits.notes.map(note => note.localDate), newestFirst(notes).slice(0, 12).map(note => note.localDate));
        const taskIds = newestFirst(tasks).map(task => task.publicId);
        assert.deepEqual(hits.tasks.map(task => task.publicId), taskIds);
        const descriptions = await owner.query("organization:search", { workspaceId, text: "survey" });
        assert.deepEqual(descriptions.tasks.map(task => task.publicId), taskIds);
        const capturePage = cursor => owner.query("captures:search", {
          workspaceId, text: "inspection", paginationOpts: { numItems: 1, cursor },
        });
        const first = await capturePage(null);
        assert.equal(first.isDone, false);
        const second = await capturePage(first.continueCursor);
        assert.deepEqual([first.page[0].publicId, second.page[0].publicId],
          newestFirst(captures).map(capture => capture.publicId));
      }
    } finally {
      await owner.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
    }
  }, 3620);
});
