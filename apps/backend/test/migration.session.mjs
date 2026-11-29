import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference as ref } from "convex/server";
import { withLocalProvider } from "./provider.local.mjs";

test("reconciles divergent SQLite devices, imports the survivors and restores the exported workspace on local Convex", { timeout: 180_000 }, async () => {
  const scratch = await mkdtempDisposable(join(tmpdir(), "klaxon-p1-migration-"));
  try {
    const dbPath = join(scratch.path, "legacy.sqlite");
    const phonePath = join(scratch.path, "phone.sqlite");
    const output = join(scratch.path, "export");
    const seed = [
      "from pathlib import Path",
      "import sqlite3, sys",
      "from probe import seed_fixture",
      "seed_fixture(Path(sys.argv[1]))",
      "with sqlite3.connect(sys.argv[1]) as db:",
      "    db.execute('UPDATE reminders SET repeat_rule = ?, state = ?, snooze_until = ? WHERE id = ?', (sys.argv[2], 'snoozed', 200, 'r'))",
      "    db.executemany(\"INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at) VALUES(?,?,172800000,1,'pending',1,2)\", [('tie-z','Later in tie'), ('tie-a','Earlier in tie')])",
      "with sqlite3.connect(sys.argv[1]) as desktop, sqlite3.connect(sys.argv[3]) as phone:",
      "    desktop.backup(phone)",
      "    add_capture = \"INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES (?,?,'[]',1,?)\"",
      "    desktop.execute(add_capture, ('desktop-only', 'Desktop draft', 3))",
      "    phone.execute(add_capture, ('phone-only', 'Phone draft', 3))",
      "    desktop.execute(add_capture, ('edited', 'Edited after deletion', 5))",
      "    phone.execute(\"DELETE FROM thoughts WHERE id='c'\")",
      "    phone.executemany('INSERT INTO tombstones VALUES (?,?)', [('c', 2), ('edited', 4), ('s', 3)])",
      "    phone.execute(\"DELETE FROM task_steps WHERE id='s'\")",
      "    desktop.execute(\"UPDATE task_steps SET updated_at=5 WHERE id='s'\")",
      "    phone.execute(\"UPDATE day_notes SET body='', updated_at=4 WHERE day='2026-11-23'\")",
    ].join("\n");
    const weekly = { kind: "weekly", weekdays: [1, 1, 4] };
    execFileSync("python", ["-B", "-c", seed, dbPath, JSON.stringify(weekly), phonePath],
      { cwd: fileURLToPath(new URL("../../../spikes/migration/", import.meta.url)), windowsHide: true });
    const cli = fileURLToPath(new URL("../../../tools/migration/export_legacy.py", import.meta.url));
    const sourceArgs = ["--source", "desktop=" + dbPath, "--source", "phone=" + phonePath, "--output", output];
    execFileSync("python", ["-B", cli, "export", ...sourceArgs], { windowsHide: true });
    execFileSync("python", ["-B", cli, "verify", ...sourceArgs], { windowsHide: true });
    const [manifest, projection, report] = await Promise.all(["manifest", "projection", "report"]
      .map(name => readFile(join(output, name + ".json"), "utf8")));

    await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "migration-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const client = new ConvexHttpClient(url, { logger: false });
      const { tokens, status } = await client.mutation(ref("auth:signInWithUsernamePassword"), credentials);
      assert.equal(status, "complete");
      client.setAuth(tokens.accessToken);
      try {
        const home = await client.mutation(ref("workspaces:ensurePersonal"), {});
        const target = await client.mutation(ref("imports:createWorkspace"), { workspaceId: home._id, operationId: randomUUID() });
        const args = { workspaceId: target.workspaceId, operationId: randomUUID(), timezone: "UTC", manifest, projection, report };
        const imported = await client.mutation(ref("imports:apply"), args);
        assert.equal(imported.checkpoint.phase, "complete");
        assert.equal((await client.mutation(ref("imports:apply"), args))._id, imported._id);
        const { archive } = await client.query(ref("backups:exportWorkspace"), { workspaceId: target.workspaceId });
        const payload = JSON.parse(archive).payload;
        assert.deepEqual(payload.captures.map(row => row.body).sort(), ["Desktop draft", "Edited after deletion", "Phone draft"]);
        assert.deepEqual(payload.taskSteps.map(row => row.title), ["earlier step"]);
        assert.deepEqual(payload.dayNotes.map(row => [row.localDate, row.body]), [["2026-11-23", ""]]);
        assert.deepEqual(Object.fromEntries(JSON.parse(projection).tombstones.map(row => [row.legacyId, row.outcome])),
          { c: "deleted", edited: "surviving_version", s: "deleted" });
        assert.deepEqual(payload.reminders[0].recurrence, { kind: "weekly", weekdays: [1, 4] });
        assert.equal(payload.reminders[0].recurrenceBasis, "legacy_utc");
        assert.equal(payload.reminders[0].nextTriggerAt, undefined);
        const records = JSON.parse(projection).records;
        assert.ok(records.tasks.length && records.steps.length && records.reminders.length);
        for (const [table, bucket] of [["tasks", "tasks"], ["taskSteps", "steps"], ["reminders", "reminders"],
          ["lanes", "lanes"], ["captures", "captures"], ["dayNotes", "dayNotes"]]) {
          assert.deepEqual(payload[table].map(row => row.publicId).sort(), records[bucket].map(row => row.publicId).sort());
        }
        const bearer = "klx_" + randomBytes(32).toString("hex");
        await client.mutation("agentCredentials:issue", { workspaceId: target.workspaceId, label: "Migration plan reader",
          scopes: ["planning:read"], expiresAt: Date.now() + 600_000,
          tokenHash: createHash("sha256").update(bearer).digest("hex") });
        const reader = new Client({ name: "migration-reader", version: "1.0.0" });
        try {
          await reader.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), {
            authProvider: { token: async () => bearer },
          }));
          const result = await reader.callTool({ name: "get_planning_context",
            arguments: { date: "1970-01-01", timezone: "UTC" } });
          assert.ok(!result.isError);
          assert.equal(result.structuredContent.workspacePublicId, target.workspacePublicId);
          const { items, partial } = result.structuredContent.reminders;
          assert.equal(partial, false);
          assert.equal(items.length, 1);
          assert.partialDeepStrictEqual(items[0], { publicId: payload.reminders[0].publicId,
            dueAt: 100, triggerAt: 200, state: "snoozed", dormant: true, revision: payload.reminders[0].revision });
          assert.ok(!Object.hasOwn(items[0], "nextTriggerAt"));
        } finally {
          await reader.close();
        }
        const restore = { archive, operationId: randomUUID() };
        const restored = await client.mutation(ref("backups:restoreWorkspace"), restore);
        assert.notEqual(restored.workspaceId, target.workspaceId);
        assert.equal((await client.mutation(ref("backups:restoreWorkspace"), restore)).workspaceId, restored.workspaceId);
        // In both workspaces the owner should see an overdue snooze, while the
        // occurrence remains inert even if a stale worker tries to claim it.
        for (const workspaceId of [target.workspaceId, restored.workspaceId]) {
          // V1 lists capture ties by descending legacy ID and due-time ties by ascending ID.
          const paginationOpts = { numItems: 10, cursor: null };
          const captures = await client.query(ref("captures:list"), { workspaceId, paginationOpts });
          assert.deepEqual(captures.page.map(row => row.body), ["Phone draft", "Edited after deletion", "Desktop draft"]);
          const reminders = await client.query(ref("reminders:list"), { workspaceId, paginationOpts });
          assert.deepEqual(reminders.page.filter(row => row.dueAt === 172800000).map(row => row.title),
            ["Earlier in tie", "Later in tie"]);
          const due = await client.query(ref("reminders:due"), { workspaceId, asOf: 201 });
          assert.equal(due.partial, false);
          assert.equal(due.items.length, 1);
          const [reminder] = due.items;
          assert.equal(reminder.publicId, records.reminders[0].publicId);
          assert.equal(reminder.state, "snoozed");
          assert.equal(reminder.snoozeUntil, 200);
          assert.equal(reminder.overdue, true);
          assert.equal(reminder.dormant, true);
          assert.equal(reminder.occurrence.deliveryState, "disabled");
          const claim = await admin.function("reminders:fireDue", undefined, {
            workspaceId, publicId: reminder.publicId, expectedRevision: reminder.revision,
            occurrencePublicId: reminder.occurrence.publicId,
          });
          assert.equal(claim.status, "dormant");
          const history = await client.query(ref("reminders:history"), { workspaceId, paginationOpts: { numItems: 5, cursor: null } });
          assert.deepEqual(history.page, []);
        }
        assert.equal((await client.query(ref("backups:exportWorkspace"), { workspaceId: restored.workspaceId })).archive, archive);
      } finally {
        await client.mutation(ref("auth:signOut"), { refreshToken: tokens.refreshToken });
      }
    });
  } finally {
    await scratch.remove();
  }
});
