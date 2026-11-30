import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";
import { withPushOwner } from "./push-owner-fixture.mjs";

const page = { order: "asc", paginationOpts: { numItems: 32, cursor: null } };
async function rows(admin, table) {
  const result = await admin.query("_system/cli/tableData", { table, ...page });
  assert.equal(result.isDone, true, "Synthetic fixture exceeded its read bound");
  return result.page;
}

async function signIn(url, credentials) {
  const client = new ConvexHttpClient(url, { logger: false });
  const session = await client.mutation("auth:signInWithUsernamePassword", credentials);
  assert.equal(session.status, "complete");
  client.setAuth(session.tokens.accessToken);
  return { client, tokens: session.tokens };
}

test("a deployment ZIP recovers owner data, receipts and the point-in-time reminder job reference", { timeout: 360_000 }, async t => {
  await withPushOwner(async ({ userId, scope, device, request, client, admin, change, credentials, url,
    configure, restoreConfiguration, exportSnapshot }) => {
    await client.mutation("delivery:setEnabled", { ...scope, ...change(0), enabled: true });
    await client.mutation("delivery:register", request);
    const task = { ...scope, publicId: randomUUID() };
    const create = { ...scope, operationId: randomUUID(),
      command: { kind: "task.create", publicId: task.publicId, title: "Check synthetic recovery", status: "ready" } };
    const receipt = await client.mutation("tasks:apply", create);
    const original = await client.query("tasks:get", task);
    const dueAt = Date.now() + 30 * 86_400_000;
    const saved = await client.mutation("reminders:create", { ...scope, operationId: randomUUID(),
      reminder: { taskPublicId: task.publicId, title: "Review restored task", dueAt, timezone: "America/Chicago" } });
    const reminder = { ...scope, publicId: saved.targetPublicId };
    const pending = await client.query("reminders:get", reminder);
    assert.equal(pending.occurrence.deliveryState, "scheduled");
    const [occurrence] = await rows(admin, "reminderOccurrences");
    assert.ok(occurrence.jobId);
    const job = (await rows(admin, "_scheduled_functions")).find(row => row._id === occurrence.jobId);
    assert.equal(job?.state.kind, "pending");
    assert.equal(Math.round(job.scheduledTime), dueAt);
    const second = await client.mutation("reminders:create", { ...scope, operationId: randomUUID(),
      reminder: { title: "Synthetic appointment", dueAt: dueAt + 60_000 } });
    const secondId = { ...scope, publicId: second.targetPublicId };
    const appointment = await client.query("reminders:get", secondId);
    assert.equal(appointment.occurrence.deliveryState, "scheduled");
    const dismiss = { ...secondId, operationId: randomUUID(), occurrencePublicId: appointment.occurrence.publicId,
      expectedRevision: appointment.revision };
    const before = await signIn(url, credentials);
    await before.client.mutation("auth:signOut", { refreshToken: before.tokens.refreshToken });
    const after = await signIn(url, credentials);
    const file = await exportSnapshot();
    await configure({ ENABLED: "false" });
    assert.equal((await client.query("delivery:status", device)).available, false);
    const dismissed = await client.mutation("reminders:dismiss", dismiss);
    const expectedHash = createHash("sha256").update(await readFile(file)).digest("hex");
    // Validate the archive without printing its private table contents.
    const entries = JSON.parse(execFileSync("python.exe", ["-I", "-B", "-c",
      "import sys, zipfile, json\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps(z.namelist()))", file],
    { encoding: "utf8", windowsHide: true }));
    assert.ok(entries.includes("tasks/documents.jsonl") && entries.includes("reminderOccurrences/documents.jsonl"));
    assert.ok(entries.some(name => name.startsWith("_components/")));
    assert.ok(!entries.some(name => name.includes("_scheduled_functions/")));
    await after.client.mutation("auth:signOut", { refreshToken: after.tokens.refreshToken });
    const sourceAnon = new ConvexHttpClient(url, { logger: false });
    assert.equal((await sourceAnon.mutation("auth:refreshSession", { refreshToken: after.tokens.refreshToken })).kind, "noSession");

    await withLocalProvider(async ({ url: target, adminKey, importSnapshot }) => {
      const targetAdmin = new ConvexHttpClient(target, { logger: false });
      targetAdmin.setAdminAuth(adminKey);
      assert.deepEqual(await rows(targetAdmin, "workspaces"), []);
      await assert.rejects(importSnapshot(file, "0".repeat(64)), /checksum mismatch/);
      assert.deepEqual(await rows(targetAdmin, "workspaces"), []);
      await importSnapshot(file, expectedHash);
      const anonymous = new ConvexHttpClient(target, { logger: false });
      const refresh = refreshToken => anonymous.mutation("auth:refreshSession", { refreshToken });
      assert.equal((await refresh(before.tokens.refreshToken)).kind, "noSession");
      const rotated = await refresh(after.tokens.refreshToken);
      assert.equal(rotated.kind, "rotated");
      assert.equal(rotated.tokens.userId, userId);
      const previouslyActive = await targetAdmin.function("public:listSessions", "auth", { userId });
      assert.ok(previouslyActive.length > 0);
      await targetAdmin.function("public:revokeSessions", "auth", { sessionIds: previouslyActive.map(s => s.sessionId) });
      assert.deepEqual(await targetAdmin.function("public:listSessions", "auth", { userId }), []);
      assert.equal((await refresh(rotated.tokens.refreshToken)).kind, "noSession");
      const { client: owner, tokens } = await signIn(target, credentials);
      assert.equal(tokens.userId, userId);
      assert.equal((await owner.mutation("workspaces:ensurePersonal", {}))._id, scope.workspaceId);
      assert.deepEqual(await owner.query("tasks:get", task), original);
      assert.deepEqual(await owner.mutation("tasks:apply", create), receipt);
      const recovered = await owner.query("reminders:get", reminder);
      assert.deepEqual(recovered.occurrence, pending.occurrence);
      assert.equal(recovered.taskPublicId, task.publicId);
      const restoredOccurrences = await rows(targetAdmin, "reminderOccurrences");
      assert.equal(restoredOccurrences.length, 2);
      assert.deepEqual(restoredOccurrences.find(row => row._id === occurrence._id), occurrence);
      assert.equal((await rows(targetAdmin, "_scheduled_functions")).some(row => row._id === occurrence.jobId), false);
      assert.equal((await owner.query("delivery:status", device)).available, false);
      const reconcile = () => targetAdmin.function("deliveryWorker:reconcile", undefined,
        { ...scope, state: "pending", after: Date.now(), cursor: null });
      await reconcile();
      assert.deepEqual(await rows(targetAdmin, "reminderOccurrences"), restoredOccurrences);
      assert.deepEqual((await owner.query("reminders:get", secondId)).occurrence, appointment.occurrence);
      const recoveredDismissal = await owner.mutation("reminders:dismiss", dismiss);
      assert.equal(recoveredDismissal.revision, dismissed.revision);
      assert.deepEqual(await owner.mutation("reminders:dismiss", dismiss), recoveredDismissal);
      await restoreConfiguration(target, adminKey);
      await Promise.all([reconcile(), reconcile()]);
      const repaired = await rows(targetAdmin, "reminderOccurrences");
      const rearmed = repaired.find(row => row._id === occurrence._id);
      assert.equal(repaired.find(row => row.publicId === dismiss.occurrencePublicId)?.state, "dismissed");
      assert.notEqual(rearmed.jobId, occurrence.jobId, "Future occurrence must point to a real replacement job");
      assert.deepEqual(rearmed, { ...occurrence, jobId: rearmed.jobId, revision: occurrence.revision + 1,
        updatedAt: rearmed.updatedAt });
      await reconcile();
      const jobs = (await rows(targetAdmin, "_scheduled_functions")).filter(row => row.name === job.name);
      assert.deepEqual(jobs.map(row => [row._id, row.state.kind, Math.round(row.scheduledTime)]),
        [[rearmed.jobId, "pending", dueAt]]);
      assert.deepEqual(await rows(targetAdmin, "reminderOccurrences"), repaired);
      assert.equal((await rows(targetAdmin, "deliveryAttempts")).length, 0);
      await owner.mutation("auth:signOut", { refreshToken: tokens.refreshToken });
      assert.equal((await rows(targetAdmin, "tasks")).length, 1);
      t.diagnostic("Restored owner, workspace, task and write receipt matched. Revoked restored sessions before fresh sign-in. Reconciliation scheduled exactly one replacement job for the original future occurrence.");
    }, 3638);
  }, 3636);
});

async function waitForRow(read, deadline, label) {
  do {
    const row = await read();
    if (row) return row;
    await delay(250);
  } while (Date.now() < deadline);
  assert.fail(label);
}

test("a deployment ZIP restores a fired snoozed recurrence and repairs its missing rollover once", { timeout: 600_000 }, async t => {
  await using archive = await mkdtempDisposable(join(tmpdir(), "klaxon-rollover-"));
  const file = join(archive.path, "deployment.zip");
  let source;
  await withPushOwner(async ({ scope, client, admin, change, request, exportSnapshot, restoreConfiguration }) => {
    await client.mutation("delivery:setEnabled", { ...scope, ...change(0), enabled: true });
    await client.mutation("delivery:register", request);
    const dueAt = Date.now() - 10 * 60_000;
    const saved = await client.mutation("reminders:create", { ...scope, operationId: randomUUID(),
      reminder: { title: "Synthetic recurring reminder", dueAt, timezone: "UTC", recurrence: { kind: "daily" } } });
    const reminder = { ...scope, publicId: saved.targetPublicId };
    const original = await client.query("reminders:get", reminder);
    const snoozeUntil = Date.now() + 4_000;
    await client.mutation("reminders:snooze", { ...reminder, ...change(original.revision),
      occurrencePublicId: original.occurrence.publicId, snoozeUntil });
    const snoozed = await client.query("reminders:get", reminder);
    const occurrencePublicId = snoozed.occurrence.publicId;
    assert.equal(snoozed.state, "snoozed");
    const fired = await waitForRow(async () => (await rows(admin, "reminderOccurrences")).find(row =>
      row.publicId === occurrencePublicId && row.state === "fired" && row.deliveryState === "accepted_by_provider"),
    snoozeUntil + 45_000, "The snoozed dispatch did not finish its synthetic delivery");
    assert.equal(fired.dueAt, dueAt);
    assert.equal(fired.snoozeUntil, snoozeUntil);
    assert.ok(fired.firedAt >= snoozeUntil);
    const attempts = await rows(admin, "deliveryAttempts");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].occurrenceId, fired._id);
    assert.equal(attempts[0].status, "accepted_by_provider");
    assert.equal(attempts[0].providerStatus, 201);
    const job = (await rows(admin, "_scheduled_functions")).find(row => row._id === fired.jobId);
    assert.match(job?.name, /rollover$/);
    assert.equal(job.state.kind, "pending");
    const cutoff = snoozeUntil + 5 * 60_000;
    assert.equal(Math.round(job.scheduledTime), cutoff);
    const review = { ...reminder, expectedRevision: snoozed.revision, occurrencePublicId, expectedJobId: fired.jobId };
    await copyFile(await exportSnapshot(), file);
    source = { review, cutoff, fired, attempts, jobName: job.name, restoreConfiguration,
      sha256: createHash("sha256").update(await readFile(file)).digest("hex") };
  }, 3640, { syntheticPush: true });

  // Exiting the source fixture stops its scheduler before the restored target starts.
  await withLocalProvider(async ({ url, adminKey, importSnapshot }) => {
    const { review, cutoff, fired, attempts, jobName, sha256, restoreConfiguration } = source;
    function operatorClient() {
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      return admin;
    }
    const admin = operatorClient();
    const secondOperator = operatorClient();
    const recover = (operator = admin) => operator.function("deliveryWorker:recoverRollover", undefined, review);
    await importSnapshot(file, sha256);
    const occurrences = () => rows(admin, "reminderOccurrences");
    const jobs = () => rows(admin, "_scheduled_functions");
    const current = async () => (await occurrences()).find(row => row._id === fired._id);
    assert.deepEqual(await current(), fired);
    assert.deepEqual(await rows(admin, "deliveryAttempts"), attempts);
    assert.ok(!(await jobs()).some(job => job._id === fired.jobId));
    assert.equal((await recover()).status, "disabled");
    assert.deepEqual(await current(), fired);
    await restoreConfiguration(url, adminKey);
    const race = await Promise.all([recover(), recover(secondOperator)]);
    assert.deepEqual(race.map(result => result.status).sort(), ["job_present", "scheduled"]);
    const repaired = await current();
    assert.notEqual(repaired.jobId, fired.jobId);
    assert.deepEqual(repaired, { ...fired, jobId: repaired.jobId });
    const pending = (await jobs()).filter(job => job.name === jobName);
    assert.deepEqual(pending.map(job => [job._id, job.state.kind, Math.round(job.scheduledTime)]),
      [[repaired.jobId, "pending", cutoff]]);
    assert.deepEqual(await rows(admin, "deliveryAttempts"), attempts);
    assert.equal((await recover()).status, "job_present");

    // Let the pinned scheduler cross the actual five-minute delivery window.
    await delay(Math.max(0, cutoff - Date.now()));
    const advanced = await waitForRow(async () => {
      const occurrence = await current();
      return occurrence?.rolledOverAt !== undefined && occurrence;
    }, cutoff + 30_000, "Restored scheduler did not advance the fired occurrence");
    assert.ok(advanced.rolledOverAt >= cutoff);
    assert.equal(advanced.jobId, undefined);
    assert.equal(advanced.firedAt, fired.firedAt);
    assert.equal(advanced.deliveryState, "accepted_by_provider");
    const finished = await occurrences();
    assert.deepEqual(finished.map(row => row.state).sort(), ["cancelled", "fired", "pending"]);
    const successor = finished.find(row => row.state === "pending");
    assert.equal(successor.reminderId, fired.reminderId);
    assert.equal(successor.reminderRevision, review.expectedRevision + 1);
    assert.equal(successor.dueAt, fired.dueAt + 86_400_000);
    assert.equal(successor.deliveryState, "scheduled");
    const scheduled = await jobs();
    assert.equal(scheduled.find(job => job._id === repaired.jobId)?.state.kind, "success");
    assert.deepEqual(scheduled.filter(job => job.state.kind === "pending")
      .map(job => [job._id, Math.round(job.scheduledTime)]), [[successor.jobId, successor.dueAt]]);
    assert.equal((await recover()).status, "already_advanced");
    assert.deepEqual(await occurrences(), finished);
    assert.deepEqual(await rows(admin, "deliveryAttempts"), attempts);
    t.diagnostic("One accepted synthetic attempt survived the ZIP. The two operators produced one rollover at the original snooze cutoff. The scheduler advanced once and armed one future occurrence.");
  }, 3642, { syntheticPush: true });
});
