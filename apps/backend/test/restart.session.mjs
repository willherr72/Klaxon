import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("task, recurring reminder and dismissal receipt survive a graceful Convex restart", { timeout: 180_000 }, async t => {
  await withLocalProvider(async ({ url, adminKey, restart }) => {
    const credentials = { username: "restart-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const client = new ConvexHttpClient(url, { logger: false });
    const session = await client.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    client.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await client.mutation("workspaces:ensurePersonal", {});
    const device = { workspaceId, deviceId: randomUUID() };
    const delivery = await client.query("delivery:status", device);
    assert.equal(delivery.available, false);
    assert.equal(delivery.enabled, false);
    const task = { workspaceId, publicId: randomUUID() };
    await client.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
      command: { kind: "task.create", publicId: task.publicId, title: "Inspect fixture", status: "inbox" } });
    const savedTask = await client.query("tasks:get", task);
    assert.equal(savedTask.title, "Inspect fixture");

    // Use next year's March transition. At 09:00 in Chicago the daily interval is 23 hours.
    const year = new Date().getUTCFullYear() + 1;
    const springSunday = 8 + (7 - new Date(Date.UTC(year, 2, 1)).getUTCDay()) % 7;
    const firstDue = Date.UTC(year, 2, springSunday - 1, 15);
    const nextDue = Date.UTC(year, 2, springSunday, 14);
    const created = await client.mutation("reminders:create", { workspaceId, operationId: randomUUID(),
      reminder: { taskPublicId: task.publicId, title: "Inspect again", dueAt: firstDue,
        timezone: "America/Chicago", recurrence: { kind: "daily" } } });
    const reminder = { workspaceId, publicId: created.targetPublicId };
    const first = await client.query("reminders:get", reminder);
    const dismiss = { ...reminder, expectedRevision: first.revision, occurrencePublicId: first.occurrence.publicId,
      operationId: randomUUID() };
    const receipt = await client.mutation("reminders:dismiss", dismiss);
    const current = await client.query("reminders:get", reminder);
    assert.equal(current.revision, first.revision + 1);
    assert.equal(receipt.revision, current.revision);
    assert.ok(receipt.activityEventId);
    assert.notEqual(current.occurrence.publicId, dismiss.occurrencePublicId);
    assert.equal(current.taskPublicId, task.publicId);
    assert.equal(current.dormant, false);
    assert.equal(current.dueAt, nextDue);
    assert.equal(current.nextTriggerAt, nextDue);
    assert.equal(current.occurrence.dueAt, nextDue);
    const page = { workspaceId, paginationOpts: { cursor: null, numItems: 10 } };
    const history = await client.query("reminders:history", page);
    assert.equal(history.isDone, true);
    assert.equal(history.page.length, 2);
    assert.deepEqual(history.page.filter(row => row.state === "pending"), [current.occurrence]);
    assert.deepEqual(history.page.filter(row => row.state === "dismissed").map(row => [row.publicId, row.dueAt]),
      [[dismiss.occurrencePublicId, firstDue]]);
    assert.ok(history.page.every(row => row.deliveryState === "disabled"));
    assert.equal((await client.query("reminders:due", { workspaceId, asOf: nextDue })).deliveryEnabled, false);

    const { previousPid, pid } = await restart();
    assert.notEqual(previousPid, pid);
    const reopened = new ConvexHttpClient(url, { auth: session.tokens.accessToken, logger: false });
    assert.deepEqual(await reopened.query("tasks:get", task), savedTask);
    assert.deepEqual(await reopened.query("reminders:get", reminder), current);
    assert.deepEqual(await reopened.query("reminders:history", page), history);
    assert.deepEqual(await reopened.mutation("reminders:dismiss", dismiss), receipt);
    await assert.rejects(reopened.mutation("reminders:dismiss", { ...dismiss, operationId: randomUUID() }),
      error => error?.data?.code === "REVISION_CONFLICT");
    assert.deepEqual(await reopened.query("reminders:history", page), history);
    assert.deepEqual(await reopened.query("reminders:get", reminder), current);
    assert.deepEqual((await reopened.query("reminders:due", { workspaceId, asOf: nextDue - 1 })).items, []);
    const due = await reopened.query("reminders:due", { workspaceId, asOf: nextDue });
    assert.deepEqual(due.items.map(row => row.occurrence.publicId), [current.occurrence.publicId]);
    assert.equal(due.deliveryEnabled, false);
    assert.deepEqual(await reopened.query("delivery:status", device), delivery);
    t.diagnostic(`Loopback ports 3296/3297, backend PID ${previousPid} -> ${pid}, due ${new Date(nextDue).toISOString()}`);
  }, 3296, { restartable: true });
});
