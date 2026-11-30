import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";
import { baselineCommit, prepareUpgradeBaseline } from "./schema-upgrade.baseline.mjs";

// Inspect only synthetic application rows via the same read-only system query
// as 'convex data'. This exposes internal identities omitted by the public API.
async function tableRows(admin, table) {
  const result = await admin.query("_system/cli/tableData", { table, order: "asc",
    paginationOpts: { cursor: null, numItems: 10 } });
  assert.equal(result.isDone, true);
  return result.page;
}

test("upgrade a populated historical backend and restore its portable archive", { timeout: 360_000 }, async t => {
  await withLocalProvider(async ({ url, adminKey, upgradeToCurrent }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "upgrade-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    const userId = await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    const workspace = await owner.mutation("workspaces:ensurePersonal", {});
    const workspaceId = workspace._id;
    assert.equal(workspace.ownerId, userId);

    const taskPublicId = "upgrade-task";
    const blockPublicId = "upgrade-block";
    const startAt = Date.UTC(new Date().getUTCFullYear() + 1, 0, 15, 9);
    const endAt = startAt + 60 * 60_000;
    const localDate = new Date(startAt).toISOString().slice(0, 10);
    const timezone = "UTC";
    const createTask = { workspaceId, operationId: randomUUID(), command: { kind: "task.create",
      publicId: taskPublicId, title: "Prepare fixture", plannedDate: localDate } };
    const taskReceipt = await owner.mutation("tasks:apply", createTask);
    const createBlock = { workspaceId, operationId: randomUUID(), command: { kind: "block.create",
      publicId: blockPublicId, taskPublicId, startAt, endAt, timezone, locked: true } };
    const blockReceipt = await owner.mutation("calendar:apply", createBlock);
    const reminderReceipt = await owner.mutation("reminders:create", { workspaceId, operationId: randomUUID(),
      reminder: { taskPublicId, title: "Check fixture", dueAt: endAt, timezone, recurrence: { kind: "daily" } } });
    const reminderPublicId = reminderReceipt.targetPublicId;
    const reminder = id => owner.query("reminders:get", { workspaceId: id, publicId: reminderPublicId });
    const first = await reminder(workspaceId);
    const snooze = { workspaceId, publicId: reminderPublicId, operationId: randomUUID(),
      expectedRevision: first.revision, occurrencePublicId: first.occurrence.publicId, snoozeUntil: endAt + 300_000 };
    const snoozeReceipt = await owner.mutation("reminders:snooze", snooze);

    const task = id => owner.query("tasks:get", { workspaceId: id, publicId: taskPublicId });
    const blocks = async id => (await owner.query("calendar:list", { workspaceId: id, localDate, view: "day", timezone })).blocks;
    const conflicts = async id => (await owner.query("calendar:checkPlacement",
      { workspaceId: id, startAt: startAt + 60_000, endAt: endAt - 60_000 })).conflicts;
    const savedTask = await task(workspaceId);
    const savedReminder = await reminder(workspaceId);
    const savedBlocks = await blocks(workspaceId);
    const savedConflicts = await conflicts(workspaceId);
    assert.partialDeepStrictEqual(savedTask, { workspaceId, publicId: taskPublicId, revision: 1 });
    assert.partialDeepStrictEqual(savedReminder, { publicId: reminderPublicId, taskPublicId, state: "snoozed",
      revision: 2, dormant: false, nextTriggerAt: snooze.snoozeUntil });
    assert.partialDeepStrictEqual(savedBlocks, [{ publicId: blockPublicId, taskId: savedTask._id, locked: true, revision: 1 }]);
    assert.deepEqual(savedConflicts, [{ kind: "block", publicId: blockPublicId, startAt, endAt, locked: true }]);
    const [storedBlock] = await tableRows(admin, "timeBlocks");
    assert.ok(storedBlock._id && !Object.hasOwn(storedBlock, "overlapPivot"));
    const storedReminders = await tableRows(admin, "reminders");
    const storedOccurrences = await tableRows(admin, "reminderOccurrences");
    assert.deepEqual(storedOccurrences.map(row => row.state).sort(), ["cancelled", "snoozed"]);
    const { archive } = await owner.query("backups:exportWorkspace", { workspaceId });
    assert.partialDeepStrictEqual(JSON.parse(archive), { format: "klaxon.workspace", version: 1,
      payload: { timeBlocks: [{ taskId: taskPublicId }], reminders: [{ taskId: taskPublicId }] } });

    await upgradeToCurrent();
    assert.equal(await owner.query("auth:isAuthenticated", {}), true);
    assert.deepEqual(await owner.mutation("workspaces:ensurePersonal", {}), workspace);
    assert.deepEqual(await task(workspaceId), savedTask);
    assert.deepEqual(await reminder(workspaceId), savedReminder);
    assert.deepEqual(await tableRows(admin, "timeBlocks"), [storedBlock]);
    assert.deepEqual(await tableRows(admin, "reminders"), storedReminders);
    assert.deepEqual(await tableRows(admin, "reminderOccurrences"), storedOccurrences);
    assert.deepEqual(await blocks(workspaceId), savedBlocks);
    assert.deepEqual(await conflicts(workspaceId), savedConflicts);
    const backfill = () => admin.function("calendar:backfillOverlapIndex", undefined, {});
    assert.deepEqual(await backfill(), { updated: 1 });
    assert.deepEqual(await backfill(), { updated: 0 });
    const [{ overlapPivot, ...backfilledBlock }] = await tableRows(admin, "timeBlocks");
    assert.match(overlapPivot, /^[0-9a-f]{16}$/);
    assert.deepEqual(backfilledBlock, storedBlock);
    assert.deepEqual(await blocks(workspaceId), savedBlocks);
    assert.deepEqual(await conflicts(workspaceId), savedConflicts);
    assert.deepEqual(await owner.mutation("tasks:apply", createTask), taskReceipt);
    assert.deepEqual(await owner.mutation("calendar:apply", createBlock), blockReceipt);
    assert.deepEqual(await owner.mutation("reminders:snooze", snooze), snoozeReceipt);
    assert.deepEqual(await tableRows(admin, "reminderOccurrences"), storedOccurrences);

    const { workspaceId: restored, workspacePublicId } = await owner.mutation("backups:restoreWorkspace",
      { archive, operationId: randomUUID() });
    assert.notEqual(restored, workspaceId);
    assert.notEqual(workspacePublicId, workspace.publicId);
    const copiedTask = await task(restored);
    assert.notEqual(copiedTask._id, savedTask._id);
    assert.partialDeepStrictEqual(copiedTask, { workspaceId: restored, publicId: taskPublicId, title: savedTask.title,
      revision: savedTask.revision });
    const restoredBlock = (await tableRows(admin, "timeBlocks")).find(row => row.workspaceId === restored);
    assert.notEqual(restoredBlock._id, storedBlock._id);
    assert.deepEqual(await blocks(restored), [{ ...savedBlocks[0], taskId: copiedTask._id }]);
    assert.deepEqual(await conflicts(restored), savedConflicts);
    const restoredReminder = (await tableRows(admin, "reminders")).find(row => row.workspaceId === restored);
    assert.notEqual(restoredReminder._id, storedReminders[0]._id);
    assert.equal(restoredReminder.taskId, copiedTask._id);
    assert.partialDeepStrictEqual(await reminder(restored), { publicId: reminderPublicId, taskPublicId, revision: 2,
      state: "snoozed", dormant: true, nextTriggerAt: snooze.snoozeUntil });
    assert.deepEqual(await tableRows(admin, "reminderOccurrences"), storedOccurrences);

    const update = { workspaceId, operationId: randomUUID(), command: { kind: "task.update", publicId: taskPublicId,
      expectedRevision: savedTask.revision, patch: { title: "Reviewed after upgrade" } } };
    const edited = await owner.mutation("tasks:apply", update);
    assert.equal(edited.revision, savedTask.revision + 1);
    assert.deepEqual(await owner.mutation("tasks:apply", update), edited);
    await assert.rejects(owner.mutation("tasks:apply", { ...update, operationId: randomUUID() }),
      error => error?.data?.code === "REVISION_CONFLICT");
    assert.partialDeepStrictEqual(await task(workspaceId), { _id: savedTask._id, publicId: taskPublicId,
      revision: edited.revision, title: update.command.patch.title });
    assert.deepEqual(await task(restored), copiedTask);
    t.diagnostic(`Local P2 commit ${baselineCommit} -> working draft, ports 3650/3651, overlap backfill 1 -> 0`);
  }, 3650, { prepareUpgradeBaseline });
});
