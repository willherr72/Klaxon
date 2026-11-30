import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("project order, an applied day plan, a locked task block and a snoozed recurring reminder restore together", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "restore-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    try {
      const workspace = await owner.mutation("workspaces:ensurePersonal", {});
      const source = workspace._id;
      const write = (name, args) => owner.mutation(name, { workspaceId: source, operationId: randomUUID(), ...args });
      const projects = [
        { publicId: "z-estimates", area: "Work" },
        { publicId: "m-trip", area: "Personal" },
        { publicId: "a-quotes", area: "Work" },
      ];
      for (const project of projects) {
        await write("tasks:apply", { command: { kind: "project.create", name: project.publicId, ...project } });
      }
      async function checkProjectOrder(workspaceId, expected, area) {
        let cursor = null;
        const seen = [];
        for (let page = 0; page <= projects.length; page++) {
          const result = await owner.query("projects:list", { workspaceId, ...(area && { area }),
            paginationOpts: { numItems: 1, cursor } });
          assert.ok(result.page.length <= 1);
          for (const project of result.page) {
            assert.equal(project.rank, 0);
            seen.push(project.publicId);
          }
          if (result.isDone) return assert.deepEqual(seen, expected);
          cursor = result.continueCursor;
        }
        assert.fail("Project listing did not reach its final page");
      }
      const timezone = "America/Chicago";
      // January 15 at 09:00 Chicago, far enough ahead for preview approval and snooze.
      const startAt = Date.UTC(new Date().getUTCFullYear() + 1, 0, 15, 15);
      const date = new Date(startAt);
      const localDate = date.toISOString().slice(0, 10);
      const weekday = (date.getUTCDay() + 6) % 7;
      const minute = 60_000;
      const endAt = startAt + 45 * minute;
      const taskPublicId = "review-estimate";
      await write("tasks:apply", { command: { kind: "task.create", publicId: taskPublicId,
        title: "Review estimate", plannedDate: localDate, estimateMinutes: 45 } });
      await write("planning:updatePreferences", { expectedRevision: 0, preferences: { timezone,
        workHours: [{ weekday, startMinute: 540, endMinute: 720 }], breaks: [], bufferMinutes: 0,
        discretionaryMinutes: 0, lockManuallyMovedBlocks: true } });
      const preview = await write("planning:preview", { localDate, taskPublicIds: [taskPublicId], expectedDayPlanRevision: null });
      assert.deepEqual(preview.placements, [{ action: "add", taskPublicId, startAt, endAt }]);
      await write("planning:apply", { publicId: preview.publicId, expectedRevision: preview.revision });
      const blocks = async workspaceId => (await owner.query("calendar:list", { workspaceId, localDate, view: "day" })).blocks;
      const [generated] = await blocks(source);
      assert.partialDeepStrictEqual(generated, { taskPublicId, origin: "automation", revision: 1, locked: false });
      await write("calendar:apply", { command: { kind: "block.lock", publicId: generated.publicId, expectedRevision: generated.revision } });

      const dueAt = startAt - 15 * minute;
      const snoozeUntil = startAt + 5 * minute;
      const recurrence = { kind: "weekly", weekdays: [weekday] };
      const created = await write("reminders:create", { reminder: { taskPublicId, title: "Get the estimate ready",
        timezone, dueAt, recurrence } });
      const reminder = workspaceId => owner.query("reminders:get", { workspaceId, publicId: created.targetPublicId });
      const first = await reminder(source);
      await write("reminders:snooze", { publicId: first.publicId, expectedRevision: first.revision,
        occurrencePublicId: first.occurrence.publicId, snoozeUntil });
      const history = async workspaceId => (await owner.query("reminders:history", {
        workspaceId, paginationOpts: { numItems: 10, cursor: null },
      })).page;
      const sourceHistory = await history(source);
      assert.deepEqual(sourceHistory.map(row => row.state).sort(), ["cancelled", "snoozed"]);
      const dayPlan = workspaceId => owner.query("planning:getDayPlan", { workspaceId, localDate });
      const sourcePlan = await dayPlan(source);
      const exportWorkspace = async workspaceId => (await owner.query("backups:exportWorkspace", { workspaceId })).archive;
      const archive = await exportWorkspace(source);
      const { format, version, payload } = JSON.parse(archive);
      assert.equal(format, "klaxon.workspace");
      assert.equal(version, 1);
      assert.partialDeepStrictEqual(payload.dayPlans, [{ publicId: sourcePlan.publicId, focusTaskIds: [taskPublicId] }]);
      assert.partialDeepStrictEqual(payload.timeBlocks, [{ publicId: generated.publicId, planId: sourcePlan.publicId, taskId: taskPublicId }]);
      assert.partialDeepStrictEqual(payload.reminders, [{ publicId: first.publicId, taskId: taskPublicId }]);
      const { workspaceId: copy, workspacePublicId } = await owner.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
      assert.notEqual(copy, source);
      assert.notEqual(workspacePublicId, workspace.publicId);

      for (const workspaceId of [source, copy]) {
        await checkProjectOrder(workspaceId, projects.map(project => project.publicId));
        await checkProjectOrder(workspaceId, ["z-estimates", "a-quotes"], "work");
        const task = await owner.query("tasks:get", { workspaceId, publicId: taskPublicId });
        assert.partialDeepStrictEqual(task, { workspaceId, publicId: taskPublicId, plannedDate: localDate, estimateMinutes: 45, revision: 1 });
        const plan = await dayPlan(workspaceId);
        assert.partialDeepStrictEqual(plan, { workspaceId, publicId: sourcePlan.publicId, source: "automation", revision: 2,
          localDate, timezone, focusTaskIds: [task._id], staleTaskPublicIds: [taskPublicId], needsReplan: true,
          publishedAt: sourcePlan.publishedAt });
        if (workspaceId === copy) {
          assert.notEqual(task._id, sourcePlan.focusTaskIds[0]);
          assert.notEqual(plan._id, sourcePlan._id);
        }
        const agendaBlocks = await blocks(workspaceId);
        assert.equal(agendaBlocks.length, 1);
        assert.partialDeepStrictEqual(agendaBlocks[0], { publicId: generated.publicId, taskId: task._id, taskPublicId,
          origin: "automation", locked: true, revision: 2, startAt, endAt, localDate, timezone });
        const row = await reminder(workspaceId);
        assert.partialDeepStrictEqual(row, { publicId: first.publicId, taskPublicId, timezone, recurrence,
          recurrenceBasis: "local_timezone", recurrenceAnchorAt: dueAt, dueAt, state: "snoozed", snoozeUntil,
          nextTriggerAt: snoozeUntil, revision: 2, dormant: workspaceId === copy,
          occurrence: { reminderPublicId: first.publicId, reminderRevision: 2, dueAt, triggerAt: snoozeUntil,
            state: "snoozed", deliveryState: "disabled" } });
      }
      assert.deepEqual((await owner.query("reminders:due", { workspaceId: copy, asOf: snoozeUntil - 1 })).items, []);
      const due = await owner.query("reminders:due", { workspaceId: copy, asOf: snoozeUntil });
      assert.equal(due.deliveryEnabled, false);
      assert.equal(due.items.length, 1);
      const [restoredReminder] = due.items;
      assert.partialDeepStrictEqual(restoredReminder, { publicId: first.publicId, dormant: true, overdue: false });
      assert.deepEqual(await admin.function("reminders:fireDue", undefined, { workspaceId: copy,
        publicId: first.publicId, expectedRevision: restoredReminder.revision,
        occurrencePublicId: restoredReminder.occurrence.publicId }), { status: "dormant" });
      assert.deepEqual(await history(copy), []);
      assert.deepEqual(await history(source), sourceHistory);
      assert.equal(await exportWorkspace(copy), archive);

      const bearer = "klx_" + randomBytes(32).toString("hex");
      await owner.mutation("agentCredentials:issue", { workspaceId: copy, label: "Restored plan reader",
        scopes: ["planning:read"], expiresAt: Date.now() + 600_000,
        tokenHash: createHash("sha256").update(bearer).digest("hex") });
      async function readerReminders() {
        const response = await fetch(new URL("/api/v1/planning/context", siteUrl), {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
          body: JSON.stringify({ workspacePublicId, date: localDate, timezone }),
        });
        assert.equal(response.status, 200);
        return (await response.json()).reminders;
      }
      const expectedRow = { publicId: first.publicId, taskPublicId, state: "snoozed", dueAt,
        nextTriggerAt: snoozeUntil, triggerAt: snoozeUntil };
      const snapshot = await readerReminders();
      assert.equal(snapshot.partial, false);
      assert.equal(snapshot.items.length, 1);
      assert.partialDeepStrictEqual(snapshot.items[0], { ...expectedRow, revision: 2, dormant: true });
      assert.deepEqual(await history(copy), []);
      assert.equal(await exportWorkspace(copy), archive);
      const activation = await owner.mutation("reminders:activate", { workspaceId: copy, publicId: first.publicId,
        expectedRevision: restoredReminder.revision, operationId: randomUUID() });
      const active = await readerReminders();
      assert.equal(active.items.length, 1);
      assert.partialDeepStrictEqual(active.items[0], { ...expectedRow, revision: activation.revision, dormant: false });
      assert.equal((await history(copy)).length, 1);
      assert.deepEqual(await history(source), sourceHistory);

      // An edit traverses the restored block-to-plan link and leaves the source plan and lock intact.
      await owner.mutation("calendar:apply", { workspaceId: copy, operationId: randomUUID(),
        command: { kind: "block.unlock", publicId: generated.publicId, expectedRevision: 2 } });
      assert.equal((await dayPlan(copy)).revision, 3);
      assert.partialDeepStrictEqual((await blocks(copy))[0], { publicId: generated.publicId, locked: false, revision: 3 });
      assert.equal(await exportWorkspace(source), archive);
    } finally {
      await owner.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
    }
  }, 3436);
});
