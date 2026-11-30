import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { makeFunctionReference as ref } from "convex/server";
import { withPushOwner } from "./push-owner-fixture.mjs";

test("pinned Convex runtime enrolls, replays and revokes Web Push", { timeout: 180_000 }, async () => {
  await withPushOwner(async ({ scope, device, status, mutate, change, request, publicKey }) => {
    const initial = await status();
    assert.ok(initial.available && initial.publicKey === publicKey);
    assert.equal(initial.enabled, false);
    const grant = await mutate("delivery:setEnabled", { ...scope, ...change(0), enabled: true });

    const offCurve = Buffer.alloc(65);
    offCurve[0] = 4;
    await mutate("delivery:register", { ...request, subscription: { ...request.subscription,
      keys: { ...request.subscription.keys, p256dh: offCurve.toString("base64url") } } }, "INVALID_SUBSCRIPTION");
    const enrolled = await mutate("delivery:register", request);
    assert.deepEqual(await mutate("delivery:register", request), enrolled);
    const current = await status();
    assert.equal(current.enabled, true);
    assert.equal(current.device?.active, true);
    assert.equal(current.device?.revision, enrolled.revision);

    // A new operation with the same subscription must decrypt the saved envelope to stay at this revision.
    const unchanged = await mutate("delivery:register", { ...request, ...change(enrolled.revision) });
    assert.equal(unchanged.revision, enrolled.revision);
    await mutate("delivery:register", { ...request, deviceId: randomUUID(), ...change(0) }, "SUBSCRIPTION_IN_USE");

    await mutate("delivery:revoke", { ...device, ...change(enrolled.revision) });
    assert.equal((await status()).device?.active, false);
    await mutate("delivery:setEnabled", { ...scope, ...change(grant.revision), enabled: false });
    assert.equal((await status()).enabled, false);
  });
});

test("pinned Convex runtime returns and withdraws one native reminder reservation", { timeout: 180_000 }, async () => {
  await withPushOwner(async ({ userId, scope, device, status, mutate, change, request, admin, client, configure }) => {
    await mutate("delivery:setEnabled", { ...scope, ...change(0), enabled: true });
    const web = await mutate("delivery:register", request);
    await configure({ ENABLED: "false" });
    assert.equal((await status()).available, false);

    const binding = { ...device, subscriptionPublicId: web.targetPublicId };
    // Before firing, deployed clients on either wire version should see the same grant and reservations.
    const query = async () => {
      const endpoint = ref("nativeReminders:schedule");
      const [legacy, current] = await Promise.all([
        client.query(endpoint, binding),
        client.query(endpoint, { ...binding, scheduleVersion: 2 }),
      ]);
      assert.equal(Object.hasOwn(legacy, "scheduleVersion"), false);
      assert.deepEqual(current, { ...legacy, scheduleVersion: 2 });
      return legacy;
    };
    const initial = await query();
    assert.deepEqual(initial.scope, { ...device, userId });
    assert.deepEqual(initial.rows, []);
    assert.equal(initial.grant.enabled, false);

    const ownerConsent = await mutate("nativeReminders:setEnabled", { ...scope, ...change(0), enabled: true });
    const pairing = { ...binding, userId, grantRevision: ownerConsent.revision, subscriptionRevision: web.revision };
    // This internal call stands in for a pairing bridge on the disposable backend.
    const deviceRevision = await admin.function("nativeReminders:setDevice", undefined,
      { ...pairing, expectedRevision: 0, active: true });
    const dueAt = Date.now() + 7 * 86_400_000;
    const saved = await mutate("reminders:create", { ...scope, operationId: randomUUID(),
      reminder: { title: "Synthetic native schedule", dueAt, timezone: "America/Chicago" } });
    const reminder = await client.query(ref("reminders:get"), { ...scope, publicId: saved.targetPublicId });
    const target = { ...binding, userId, grantRevision: ownerConsent.revision, deviceRevision,
      reminderPublicId: reminder.publicId, reminderRevision: reminder.revision, occurrencePublicId: reminder.occurrence.publicId };
    assert.equal(await admin.function("nativeReminders:assign", undefined, target), true);
    assert.equal(await admin.function("nativeReminders:assign", undefined, target), true);
    const scheduled = await query();
    assert.deepEqual(scheduled, {
      scope: initial.scope, complete: true, grant: { enabled: true, active: true, grantRevision: ownerConsent.revision,
        deviceRevision }, rows: [{ publicId: reminder.occurrence.publicId, reminderRevision: reminder.revision,
        triggerAt: dueAt, state: "pending", dormant: false, route: "native", routeRevision: 1 }],
    });
    await admin.function("nativeReminders:release", undefined, target);
    assert.deepEqual(await query(), { ...scheduled, rows: [] });
    assert.equal(await admin.function("nativeReminders:assign", undefined, target), false);
    await mutate("nativeReminders:setEnabled", { ...scope, ...change(ownerConsent.revision), enabled: false });
    const revoked = await query();
    assert.ok(revoked.complete && !revoked.grant.active && !revoked.grant.enabled);
    assert.deepEqual(revoked.rows, []);
  });
});
