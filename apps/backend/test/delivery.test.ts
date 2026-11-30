import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { defineAssignedIssuesPoll, type ReadAssignedIssues } from "../convex/model/linearAssignedPoll";
import { sealProviderTokens } from "../convex/model/providerTokens";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const api = anyApi.delivery;
const page = { paginationOpts: { cursor: null, numItems: 40 } };
// P-256 generator point and disposable fixture bytes. Tests never send a request.
const p256dh = "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU";
const auth = "AAAAAAAAAAAAAAAAAAAAAA";
const endpoint = "https://fcm.googleapis.com/fcm/send/fixture";
const subscription = { endpoint, keys: { p256dh, auth } };
const write = (expectedRevision = 0) => ({ operationId: crypto.randomUUID(), expectedRevision });
const device = { deviceId: "test-device" };

function configure() {
  vi.stubEnv("KLAXON_WEB_PUSH_ENABLED", "true");
  vi.stubEnv("KLAXON_WEB_PUSH_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  vi.stubEnv("KLAXON_WEB_PUSH_VAPID_SUBJECT", "mailto:push@example.invalid");
  vi.stubEnv("KLAXON_WEB_PUSH_VAPID_PUBLIC_KEY", p256dh);
  vi.stubEnv("KLAXON_WEB_PUSH_VAPID_PRIVATE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE");
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function fixture(extraModules: Record<string, () => Promise<unknown>> = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/delivery.ts": () => import("../convex/delivery"),
    "../convex/deliveryWorker.ts": () => import("../convex/deliveryWorker"),
    "../convex/nativeReminders.ts": () => import("../convex/nativeReminders"),
    "../convex/deliveryTransport.ts": () => import("../convex/deliveryTransport"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    ...extraModules,
  } });
  const [ownerId, readerId, outsiderId] = await t.run(async ({ db }) =>
    Promise.all([db.insert("users", {}), db.insert("users", {}), db.insert("users", {})]));
  const owner = t.withIdentity({ subject: ownerId });
  const reader = t.withIdentity({ subject: readerId });
  const outsider = t.withIdentity({ subject: outsiderId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  await t.run(({ db }) => db.insert("memberships", { workspaceId, userId: readerId, role: "reader", publicId: "reader", ...recordVersion }));
  const scope = { workspaceId };
  const status = () => owner.query(api.status, { ...scope, ...device });
  const enable = () => owner.mutation(api.setEnabled, { ...scope, ...write(), enabled: true });
  const registration = { ...scope, ...device, permission: "granted", subscription } as const;
  const register = (expectedRevision = 0) => owner.mutation(api.register, { ...registration, ...write(expectedRevision) });
  return { t, owner, ownerId, reader, outsider, scope, status, enable, register, registration };
}

test("delivery defaults disabled and requires both a user grant and device registration", async () => {
  vi.stubEnv("KLAXON_WEB_PUSH_ENABLED", "false");
  const { owner, outsider, scope, status, enable, register } = await fixture();
  expect(await status()).toEqual({ available: false, enabled: false, grantRevision: 0, device: null });
  await expect(enable()).rejects.toThrow(/DELIVERY_UNAVAILABLE/);
  await expect(register()).rejects.toThrow(/DELIVERY_UNAVAILABLE/);
  await expect(outsider.query(api.status, { ...scope, ...device })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);

  configure();
  await expect(register()).rejects.toThrow(/DELIVERY_NOT_ENABLED/);
  await enable();
  expect(await status()).toMatchObject({ enabled: true, available: true, grantRevision: 1, device: null, publicKey: p256dh });
  await owner.mutation(api.setPermission, { ...scope, ...device, ...write(), permission: "denied" });
  expect(await status()).toMatchObject({ device: { permission: "denied", active: false, revision: 1 } });
  await register(1);
  expect(await status()).toMatchObject({ device: { permission: "granted", active: true, revision: 2 } });
  expect(await owner.query(api.status, scope)).toMatchObject({ enabled: true, grantRevision: 1, device: null });
  await expect(outsider.query(api.status, scope)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.query(api.status, { ...scope, deviceId: "" })).rejects.toThrow(/INVALID/);
});

test("subscription rotation preserves private storage and rejects a stale or replayed revoke", async () => {
  configure();
  const { t, owner, reader, scope, status, enable, registration } = await fixture();
  await enable();
  const initial = { ...registration, ...write() };
  const receipt = await owner.mutation(api.register, initial);
  expect(await owner.mutation(api.register, initial)).toEqual(receipt);
  const revoke = { ...scope, ...device, ...write(1) };
  await owner.mutation(api.revoke, revoke);
  expect(await t.run(({ db }) => db.query("pushSubscriptionSecrets").collect())).toEqual([]);
  const nextEndpoint = "https://fixture.notify.windows.com/new-fixture";
  await owner.mutation(api.register, { ...registration, ...write(2), subscription: { ...subscription, endpoint: nextEndpoint } });
  expect(await owner.mutation(api.revoke, revoke)).toMatchObject({ revision: 2 });
  await expect(owner.mutation(api.revoke, { ...revoke, ...write(1) })).rejects.toThrow(/REVISION_CONFLICT/);
  expect(await status()).toMatchObject({ device: { active: true, revision: 3 } });
  const storage = await t.run(async ({ db }) => ({ routes: await db.query("pushSubscriptions").collect(),
    secrets: await db.query("pushSubscriptionSecrets").collect(), receipts: await db.query("operationReceipts").collect() }));
  expect(storage.secrets).toHaveLength(1);
  expect(storage.secrets[0]).toMatchObject({ sealed: expect.any(String), iv: expect.any(String) });
  for (const privateValue of [nextEndpoint, endpoint, p256dh, auth]) expect(JSON.stringify(storage)).not.toContain(privateValue);
  expect(await reader.query(api.status, { ...scope, ...device })).toMatchObject({ enabled: false, device: null });
  expect((await reader.query(api.history, { ...scope, ...page })).page).toEqual([]);
});

test.each([
  "http://fcm.googleapis.com/fixture",
  "https://fcm.googleapis.com.evil.invalid/fixture",
  "https://fcm.googleapis.com:443/fixture",
  "https://name@fixture.notify.windows.com/fixture",
  "https://notify.windows.com/fixture",
  "https://127.0.0.1/fixture",
  "https://fcm.googleapis.com/fixture#fragment",
])("register rejects an unsupported push endpoint %s", async badEndpoint => {
  configure();
  const { owner, enable, registration } = await fixture();
  await enable();
  await expect(owner.mutation(api.register, { ...registration, ...write(),
    subscription: { ...subscription, endpoint: badEndpoint } })).rejects.toThrow(/INVALID_SUBSCRIPTION/);
});

async function liveFixture(extraModules: Record<string, () => Promise<unknown>> = {}) {
  const now = Date.parse("2027-01-01T12:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  configure();
  const helpers = await fixture(extraModules);
  await helpers.enable();
  await helpers.register();
  const dueAt = now + 60_000;
  const args = { ...helpers.scope, operationId: crypto.randomUUID(), reminder: { title: "Private title", dueAt } };
  const created = await helpers.owner.mutation(anyApi.reminders.create, args);
  const reminder = () => helpers.owner.query(anyApi.reminders.get, { ...helpers.scope, publicId: created.targetPublicId });
  const occurrences = () => helpers.t.run(({ db }) => db.query("reminderOccurrences").collect());
  const attempts = () => helpers.t.run(({ db }) => db.query("deliveryAttempts").collect());
  const system = () => helpers.t.run(({ db }) => db.system.query("_scheduled_functions").collect());
  return { ...helpers, dueAt, clock, created, reminder, occurrences, attempts, system };
}

test("an edit atomically cancels its old job and dispatch selects just the current due revision", async () => {
  const h = await liveFixture();
  const worker = anyApi.deliveryWorker;
  const [first] = await h.occurrences();
  expect(first.jobId).toBeDefined();
  const jobs = await h.system();
  expect(jobs.find(row => row._id === first.jobId)?.scheduledTime).toBe(h.dueAt);
  await h.owner.mutation(anyApi.reminders.update, { ...h.scope, ...write(1), publicId: h.created.targetPublicId,
    patch: { title: "New private title" } });
  const rows = await h.occurrences();
  const current = rows.find(row => row.reminderRevision === 2)!;
  expect(current.jobId).toBeDefined();
  expect((await h.system()).find(row => row._id === first.jobId)?.state.kind).toBe("canceled");
  h.clock.mockReturnValue(h.dueAt + 1);
  await h.t.mutation(worker.dispatch, { occurrenceId: first._id });
  expect(await h.attempts()).toEqual([]);
  await h.t.mutation(worker.dispatch, { occurrenceId: current._id });
  await h.t.mutation(worker.dispatch, { occurrenceId: current._id });
  const attempts = await h.attempts();
  expect(attempts).toHaveLength(1);
  const attempt = attempts[0];
  expect(attempt).toMatchObject({ status: "scheduled", occurrenceId: current._id, attempt: 1 });
  const claims = await Promise.all([h.t.mutation(worker.claim, { attemptId: attempt._id }),
    h.t.mutation(worker.claim, { attemptId: attempt._id })]);
  expect(claims.filter(value => value !== null)).toEqual([expect.objectContaining({
    subscription, payload: expect.objectContaining({ version: 1, kind: "klaxon.reminder", title: "Klaxon reminder",
      attemptPublicId: attempt.publicId, occurrencePublicId: current.publicId, reminderRevision: 2 }),
  })]);
  await h.t.mutation(worker.finish, { attemptId: attempt._id, outcome: { kind: "accepted", providerStatus: 201 } });
  expect((await h.reminder()).occurrence).toMatchObject({ state: "fired", deliveryState: "accepted_by_provider" });
  const history = await h.owner.query(api.history, { ...h.scope, ...page });
  expect(history.page).toEqual([expect.objectContaining({ status: "accepted_by_provider", providerStatus: 201 })]);
  expect(JSON.stringify(history)).not.toContain(endpoint);
  expect(JSON.stringify(history)).not.toContain("New private title");
  await expect(h.reader.mutation(api.acknowledge, { ...h.scope, ...device, attemptPublicId: attempt.publicId }))
    .rejects.toThrow(/ATTEMPT_UNAVAILABLE/);
  const ack = { ...h.scope, ...device, attemptPublicId: attempt.publicId };
  const result = await h.owner.mutation(api.acknowledge, ack);
  expect(await h.owner.mutation(api.acknowledge, ack)).toEqual(result);
  expect((await h.attempts())[0]).toMatchObject({ status: "acknowledged", acknowledgedAt: result.acknowledgedAt });
});

test("a scheduled action that never started gets a bounded replacement", async () => {
  const h = await liveFixture();
  const worker = anyApi.deliveryWorker;
  h.clock.mockReturnValue(h.dueAt + 1);
  const [row] = await h.occurrences();
  await h.t.mutation(worker.dispatch, { occurrenceId: row._id });
  const [first] = await h.attempts();
  h.clock.mockReturnValue(h.dueAt + 46_000);
  await h.t.mutation(worker.recover, { attemptId: first._id });
  await h.t.mutation(worker.recover, { attemptId: first._id });
  expect(await h.t.mutation(worker.claim, { attemptId: first._id })).toBeNull();
  expect(await h.attempts()).toEqual(expect.arrayContaining([
    expect.objectContaining({ attempt: 1, status: "failed", error: { code: "action_not_started" } }),
    expect.objectContaining({ attempt: 2, status: "scheduled" }),
  ]));
  expect(await h.attempts()).toHaveLength(2);
});

test("the registered action uses the offline provider response and cleans up an expired device", async () => {
  const h = await liveFixture();
  const worker = anyApi.deliveryWorker;
  const transport = vi.fn(async () => new Response(null, { status: 410 }));
  vi.stubGlobal("fetch", transport);
  h.clock.mockReturnValue(h.dueAt + 1);
  const [row] = await h.occurrences();
  await h.t.mutation(worker.dispatch, { occurrenceId: row._id });
  const [attempt] = await h.attempts();
  await h.t.action(anyApi.deliveryTransport.send, { attemptId: attempt._id });
  await h.t.action(anyApi.deliveryTransport.send, { attemptId: attempt._id });
  expect(transport).toHaveBeenCalledTimes(1);
  expect((await h.attempts())[0]).toMatchObject({ status: "failed", providerStatus: 410, error: { code: "subscription_gone" } });
  expect(await h.status()).toMatchObject({ device: { active: false, revision: 2 } });
  expect(await h.t.run(({ db }) => db.query("pushSubscriptionSecrets").collect())).toEqual([]);
});

test.each([false, true])("the scheduler delivers to a stubbed provider with automatic imports deferred=%s", async deferred => {
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", String(deferred));
  const h = await liveFixture({ "../convex/connections.ts": () => import("../convex/connections") });
  const integrations = await h.owner.query(anyApi.connections.list, { ...h.scope, paginationOpts: { cursor: null, numItems: 10 } });
  expect(integrations.automaticImportsDeferred).toBe(deferred || undefined);
  const transport = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", transport);
  h.clock.mockReturnValue(h.dueAt + 1);
  await h.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(transport).toHaveBeenCalledTimes(1);
  expect(await h.attempts()).toEqual([expect.objectContaining({ status: "accepted_by_provider" })]);
});

test("pausing a rate-limited Linear import preserves its cursor while tasks and opted-in reminders work", async () => {
  const issuePage = (endCursor: string | null) => ({ kind: "page" as const, graphPage: {
    data: { viewer: { id: "viewer", assignedIssues: { nodes: [], pageInfo: { hasNextPage: endCursor !== null, endCursor } } } },
  } });
  const readIssues = vi.fn<ReadAssignedIssues>()
    .mockResolvedValueOnce(issuePage("confirmed-page"))
    .mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 30_000 })
    .mockResolvedValue(issuePage(null));
  const push = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", push);
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const h = await liveFixture({
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/offlineLinear.ts": async () => ({ poll: defineAssignedIssuesPoll(readIssues) }),
    "../convex/tasks.ts": () => import("../convex/tasks"),
  });
  await h.owner.mutation(anyApi.connections.consent, { ...h.scope, operationId: crypto.randomUUID(),
    provider: "linear", accountId: "viewer", scopeIds: ["team"], requestedScopes: ["read"] });
  const connection = (await h.t.run(({ db }) => db.query("integrationConnections").unique()))!;
  const target = { ...h.scope, publicId: connection.publicId };
  const address = { ...h.scope, connectionId: connection._id };
  const envelope = await sealProviderTokens(connection, 1, { accessToken: "synthetic-access" });
  const { connectionRevision } = await h.t.mutation(anyApi.integrationSecrets.store, {
    ...address, ...envelope, expectedConnectionRevision: connection.revision, expectedSecretRevision: 0,
    provider: "linear", accountId: "viewer", grantedScopes: ["read"],
  });
  const poll = (expectedConnectionRevision: number, expectedCheckpointRevision: number) =>
    h.t.action(anyApi.offlineLinear.poll, { ...address, teamId: "team", expectedConnectionRevision, expectedCheckpointRevision });
  const saved = await poll(connectionRevision, 0);
  const limited = await poll(connectionRevision, saved.revision);
  const checkpoint = () => h.t.run(({ db }) => db.query("syncCheckpoints").unique());
  const before = await checkpoint();
  expect(before).toMatchObject({ cursor: "confirmed-page", revision: limited.revision, lastError: { code: "rate_limited" } });
  expect(readIssues).toHaveBeenCalledTimes(2);

  const paused = await h.owner.mutation(anyApi.connections.pause, { ...target, ...write(connectionRevision) });
  h.clock.mockReturnValue(h.dueAt + 1);
  expect(Date.now()).toBeGreaterThan(before!.retryAt!);
  await expect(poll(paused.revision, limited.revision)).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  await expect(h.t.mutation(anyApi.integrationSync.record, { ...address, scopeId: "team", stream: "assigned_issues",
    expectedConnectionRevision: paused.revision, expectedCheckpointRevision: limited.revision,
    outcome: { kind: "success", cursor: "premature" } })).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  const publicId = crypto.randomUUID();
  await h.owner.mutation(anyApi.tasks.apply, { ...h.scope, operationId: crypto.randomUUID(),
    command: { kind: "task.create", publicId, title: "Plan while paused" } });
  expect(await h.owner.query(anyApi.tasks.get, { ...h.scope, publicId })).toMatchObject({ title: "Plan while paused", revision: 1 });

  await h.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  const [attempt] = await h.attempts();
  await h.t.action(anyApi.deliveryTransport.send, { attemptId: attempt._id });
  expect(push).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ method: "POST" }));
  expect(await h.attempts()).toEqual([expect.objectContaining({ attempt: 1, status: "accepted_by_provider", providerStatus: 201 })]);
  expect((await h.reminder()).occurrence).toMatchObject({ state: "fired", deliveryState: "accepted_by_provider" });
  expect(readIssues).toHaveBeenCalledTimes(2);
  expect(await checkpoint()).toEqual(before);

  const resumed = await h.owner.mutation(anyApi.connections.resume, { ...target, ...write(paused.revision) });
  expect(await poll(resumed.revision, limited.revision)).toEqual({ state: "applied", revision: limited.revision + 1, hasNextPage: false });
  expect(readIssues).toHaveBeenCalledTimes(3);
  expect(readIssues).toHaveBeenLastCalledWith({ accountId: "viewer", teamId: "team", first: 50,
    after: "confirmed-page" }, "synthetic-access");
});

test("a native acknowledgment on another device cannot change the occurrence's Web Push outcome", async () => {
  const h = await liveFixture();
  h.clock.mockReturnValue(h.dueAt + 1);
  const [row] = await h.occurrences();
  const worker = anyApi.deliveryWorker;
  await h.t.mutation(worker.dispatch, { occurrenceId: row._id });
  const [attempt] = await h.attempts();
  await h.t.run(({ db }) => db.insert("deliveryAttempts", { ...h.scope, ...recordVersion,
    publicId: "android-attempt", occurrenceId: row._id, occurrenceKey: row.occurrenceKey,
    userId: h.ownerId, deviceId: "android", channel: "native", attempt: 1,
    status: "acknowledged", acknowledgedAt: h.dueAt, androidPostedAt: h.dueAt }));
  expect(await h.t.mutation(worker.claim, { attemptId: attempt._id })).not.toBeNull();
  await h.t.mutation(worker.finish, { attemptId: attempt._id, outcome: { kind: "gone", providerStatus: 410 } });
  expect((await h.reminder()).occurrence.deliveryState).toBe("failed");
});

test("device enrollment reconciles future occurrences and leaves dormant rows inert", async () => {
  const h = await fixture();
  configure();
  const after = Date.now();
  const dueAt = after + 60_000;
  await h.owner.mutation(anyApi.reminders.create, {
    ...h.scope, operationId: crypto.randomUUID(), reminder: { title: "Before enrollment", dueAt },
  });
  await h.t.run(({ db }) => db.insert("reminders", { ...h.scope, ...recordVersion, publicId: "restored", title: "Restored",
    priority: "normal", state: "pending", dueAt, nextTriggerAt: dueAt, timezone: "UTC" }));
  await h.enable();
  await h.register();
  await h.t.mutation(anyApi.deliveryWorker.reconcile, { ...h.scope, after, state: "pending", cursor: null });
  const rows = await h.t.run(({ db }) => db.query("reminderOccurrences").collect());
  expect(rows).toEqual([expect.objectContaining({ reminderTitle: "Before enrollment", jobId: expect.any(String) })]);
  const dormant = await h.owner.query(anyApi.reminders.get, { ...h.scope, publicId: "restored" });
  expect(dormant).toMatchObject({ dormant: true, occurrence: { deliveryState: "disabled" } });
});

test("schedule reconciliation preserves recorded cancellations and skips orphaned dispatches once due", async () => {
  const h = await liveFixture();
  const [occurrence] = await h.occurrences();
  const originalJob = occurrence.jobId!;
  const reconcile = () => h.t.mutation(anyApi.deliveryWorker.reconcile,
    { ...h.scope, after: h.dueAt - 60_000, state: "pending", cursor: null });
  await h.t.run(({ scheduler }) => scheduler.cancel(originalJob));
  await reconcile();
  expect(await h.occurrences()).toEqual([occurrence]);
  expect((await h.system()).find(row => row._id === originalJob)?.state.kind).toBe("canceled");

  // A rolled-back scheduling transaction supplies a valid ID without a scheduler row.
  let missingJob = originalJob;
  await expect(h.t.run(async ({ scheduler }) => {
    missingJob = await scheduler.runAt(h.dueAt, anyApi.deliveryWorker.dispatch, { occurrenceId: occurrence._id });
    throw new Error("Roll back the fixture job");
  })).rejects.toThrow("Roll back the fixture job");
  await h.t.run(async ({ db }) => {
    expect(await db.system.get("_scheduled_functions", missingJob)).toBeNull();
    await db.patch("reminderOccurrences", occurrence._id, { jobId: missingJob });
  });
  const jobs = await h.system();
  h.clock.mockReturnValue(h.dueAt);
  await reconcile();
  expect(await h.occurrences()).toEqual([{ ...occurrence, jobId: missingJob }]);
  expect(await h.system()).toEqual(jobs);
  expect(await h.attempts()).toEqual([]);
});

async function firedRolloverFixture() {
  const h = await liveFixture();
  const publicId = h.created.targetPublicId;
  await h.owner.mutation(anyApi.reminders.update, { ...h.scope, ...write(1), publicId,
    patch: { recurrence: { kind: "daily" } } });
  const row = (await h.occurrences()).find(value => value.reminderRevision === 2)!;
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: row._id });
  const fired = (await h.occurrences()).find(value => value._id === row._id)!;
  const originalJob = fired.jobId!;
  const target = { ...h.scope, publicId, expectedRevision: 2, occurrencePublicId: row.publicId };
  const recover = (expectedJobId: typeof originalJob) =>
    h.t.mutation(anyApi.deliveryWorker.recoverRollover, { ...target, expectedJobId });
  await h.t.run(({ scheduler }) => scheduler.cancel(originalJob));
  expect(await recover(originalJob)).toEqual({ status: "job_present", jobState: "canceled" });
  let missingJob = originalJob;
  await expect(h.t.run(async ({ scheduler }) => {
    missingJob = await scheduler.runAfter(300_000, anyApi.reminders.rollover, target);
    throw new Error("Discard fixture scheduler row");
  })).rejects.toThrow("Discard fixture scheduler row");
  await h.t.run(({ db }) => db.patch("reminderOccurrences", row._id, { jobId: missingJob }));
  return { h, row, fired, target, originalJob, missingJob, recover };
}

test("recovery replaces only the reviewed missing rollover and preserves the fired occurrence", async () => {
  const { h, row, fired, target, originalJob, missingJob, recover } = await firedRolloverFixture();
  const attempts = await h.attempts();
  expect(await recover(originalJob)).toMatchObject({ status: "stale" });
  vi.stubEnv("KLAXON_WEB_PUSH_ENABLED", "false");
  expect(await recover(missingJob)).toMatchObject({ status: "disabled" });
  configure();
  h.clock.mockReturnValue(h.dueAt + 900_000);
  expect(await recover(missingJob)).toMatchObject({ status: "scheduled" });
  expect(await recover(missingJob)).toMatchObject({ status: "job_present" });
  const repaired = (await h.occurrences()).find(value => value._id === row._id)!;
  expect(repaired).toEqual({ ...fired, jobId: repaired.jobId });
  const jobs = (await h.system()).filter(job => job.name.includes("rollover") && job.state.kind === "pending");
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ _id: repaired.jobId, scheduledTime: Date.now() });
  expect(await h.attempts()).toEqual(attempts);
  await h.t.mutation(anyApi.reminders.rollover, target);
  expect(await recover(missingJob)).toMatchObject({ status: "already_advanced" });
});

test("rollover recovery respects withdrawn consent and an owner's later snooze", async () => {
  const { h, target, missingJob, recover } = await firedRolloverFixture();
  await h.owner.mutation(api.setEnabled, { ...h.scope, ...write(1), enabled: false });
  const jobs = await h.system();
  expect(await recover(missingJob)).toEqual({ status: "disabled" });
  expect(await h.system()).toEqual(jobs);
  await h.owner.mutation(api.setEnabled, { ...h.scope, ...write(2), enabled: true });
  expect(await recover(missingJob)).toEqual({ status: "scheduled" });
  await h.owner.mutation(anyApi.reminders.snooze, { ...target, operationId: crypto.randomUUID(),
    snoozeUntil: h.dueAt + 3_600_000 });
  expect(await recover(missingJob)).toEqual({ status: "stale" });
  expect((await h.system()).filter(job => job.name.includes("rollover") && job.state.kind === "pending")).toEqual([]);
  expect(await h.reminder()).toMatchObject({ state: "snoozed", revision: 3 });
});

test("only a proven retry is requeued, and an expired claimed send remains uncertain", async () => {
  const h = await liveFixture();
  const worker = anyApi.deliveryWorker;
  h.clock.mockReturnValue(h.dueAt + 1);
  const [row] = await h.occurrences();
  await h.t.mutation(worker.dispatch, { occurrenceId: row._id });
  const [first] = await h.attempts();
  expect(await h.t.mutation(worker.claim, { attemptId: first._id })).not.toBeNull();
  const limited = { attemptId: first._id, outcome: { kind: "retry", providerStatus: 429, retryAfterMs: 5_000 } };
  await h.t.mutation(worker.finish, limited);
  await h.t.mutation(worker.finish, limited);
  const attempts = await h.attempts();
  const second = attempts.find(row => row.attempt === 2)!;
  expect(attempts).toHaveLength(2);
  expect(await h.t.mutation(worker.claim, { attemptId: second._id })).toBeNull();
  h.clock.mockReturnValue(h.dueAt + 5_010);
  expect(await h.t.mutation(worker.claim, { attemptId: second._id })).not.toBeNull();
  h.clock.mockReturnValue(h.dueAt + 55_000);
  await h.t.mutation(worker.recover, { attemptId: second._id });
  await h.t.mutation(worker.recover, { attemptId: second._id });
  expect(await h.attempts()).toHaveLength(2);
  expect((await h.attempts()).find(row => row.attempt === 2)).toMatchObject({ status: "uncertain" });
});

test("a device revoked before its action starts is cancelled without releasing secrets or sending", async () => {
  const h = await liveFixture();
  const worker = anyApi.deliveryWorker;
  h.clock.mockReturnValue(h.dueAt + 1);
  const [row] = await h.occurrences();
  await h.t.mutation(worker.dispatch, { occurrenceId: row._id });
  const [attempt] = await h.attempts();
  await h.owner.mutation(api.revoke, { ...h.scope, ...device, ...write(1) });
  expect(await h.t.mutation(worker.claim, { attemptId: attempt._id })).toBeNull();
  expect((await h.attempts())[0]).toMatchObject({ status: "cancelled" });
  expect(await h.t.run(({ db }) => db.query("pushSubscriptionSecrets").collect())).toEqual([]);
  expect((await h.owner.query(anyApi.reminders.due, { ...h.scope, asOf: h.dueAt + 10 })).items)
    .toEqual([expect.objectContaining({ state: "fired", overdue: true })]);
});

const native = anyApi.nativeReminders;

test("only a signed, currently assigned Android post can create a replayable native history item", async () => {
  const h = await pairedFixture();
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const keys = await crypto.subtle.generateKey({ ...alg, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true, ["sign", "verify"]) as CryptoKeyPair;
  const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const postPublicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
  await h.enableOwner();
  await h.t.mutation(native.setDevice, { ...h.binding, userId: h.ownerId, grantRevision: 1, subscriptionRevision: 1,
    active: true, expectedRevision: 0, postPublicKey });
  expect(await h.assign()).toBe(true);
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: h.occurrence._id });
  expect(await h.attempts()).toEqual([]);
  const report = { ...h.binding, grantRevision: 1, deviceRevision: 1, routeRevision: 1, reminderRevision: 1,
    occurrencePublicId: h.occurrence.publicId, postedAt: h.dueAt };
  async function signPost(postedAt: number) {
    const message = JSON.stringify(["klaxon.android.post.v1", h.scope.workspaceId, h.ownerId, device.deviceId,
      h.binding.subscriptionPublicId, 1, 1, report.occurrencePublicId, 1, 1, postedAt]);
    return encode(await crypto.subtle.sign(alg, keys.privateKey, new TextEncoder().encode(message)));
  }
  const signature = await signPost(report.postedAt);
  const args = { ...report, signature };
  await expect(h.owner.mutation(native.reportPost, { ...args, postedAt: h.dueAt - 1 })).rejects.toThrow();
  await expect(h.owner.mutation(native.reportPost, { ...args, postedAt: h.dueAt + 1 })).rejects.toThrow();
  await expect(h.owner.mutation(native.reportPost, { ...args, routeRevision: 2 })).rejects.toThrow();
  await expect(h.owner.mutation(native.reportPost, { ...args, subscriptionPublicId: "another-installation" })).rejects.toThrow();
  await expect(h.owner.mutation(native.reportPost, { ...args, signature: encode(new ArrayBuffer(256)) })).rejects.toThrow();
  await expect(h.reader.mutation(native.reportPost, args)).rejects.toThrow();
  await expect(h.t.mutation(native.reportPost, args)).rejects.toThrow();
  expect(await h.attempts()).toEqual([]);
  h.clock.mockReturnValue(h.dueAt + 2000);
  await h.owner.mutation(anyApi.reminders.update, { ...h.scope, ...write(1), publicId: h.target.reminderPublicId,
    patch: { dueAt: h.dueAt + 60000 } });
  h.clock.mockReturnValue(h.dueAt + 5000);
  const late = h.dueAt + 3000;
  await expect(h.owner.mutation(native.reportPost, { ...args, postedAt: late, signature: await signPost(late) })).rejects.toThrow();
  const first = await h.owner.mutation(native.reportPost, args);
  h.clock.mockReturnValue(h.dueAt + 10000);
  expect(await h.owner.mutation(native.reportPost, args)).toEqual(first);
  const history = (await h.owner.query(api.history, { ...h.scope, ...page })).page;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ channel: "native", status: "acknowledged", occurrencePublicId: report.occurrencePublicId,
    attemptedAt: report.postedAt, acknowledgedAt: h.dueAt + 5000 });
  expect(history[0].acceptedAt).toBeUndefined();
  expect(history[0].androidPostedAt).toBe(report.postedAt);
  for (const sensitive of [signature, postPublicKey, h.binding.subscriptionPublicId]) {
    expect(JSON.stringify(history)).not.toContain(sensitive);
  }
  await expect(h.owner.mutation(api.acknowledge, { ...h.scope, ...device, attemptPublicId: history[0].publicId })).rejects.toThrow();
  await h.t.mutation(native.release, h.target);
  await expect(h.owner.mutation(native.reportPost, args)).rejects.toThrow();
  expect(await h.attempts()).toHaveLength(1);
  await h.setDevice(false, 1);
  await h.setDevice(true, 2);
  await expect(h.owner.mutation(native.reportPost, args)).rejects.toThrow(/DEVICE_UNAVAILABLE/);
  expect(await h.attempts()).toHaveLength(1);
});

async function pairedFixture() {
  const h = await liveFixture();
  const [occurrence] = await h.occurrences();
  const binding = { ...h.scope, ...device, subscriptionPublicId: (await h.status()).device.publicId };
  const grants = { grantRevision: 1, deviceRevision: 1 };
  const target = { ...binding, userId: h.ownerId, reminderPublicId: h.created.targetPublicId,
    occurrencePublicId: occurrence.publicId, reminderRevision: 1, ...grants };
  const schedule = () => h.owner.query(native.schedule, binding);
  const assign = () => h.t.mutation(native.assign, target);
  const enableOwner = () => h.owner.mutation(native.setEnabled, { ...h.scope, ...write(), enabled: true });
  const setDevice = (active: boolean, expectedRevision: number) => h.t.mutation(native.setDevice, {
    ...binding, userId: h.ownerId, grantRevision: 1, subscriptionRevision: 1, active, expectedRevision,
  });
  return { ...h, occurrence, binding, target, schedule, assign, enableOwner, setDevice };
}

test("a native schedule requires independent owner consent and an explicitly paired installation", async () => {
  const h = await pairedFixture();
  expect(await h.schedule()).toMatchObject({ rows: [], grant: { enabled: false, active: false } });
  await expect(h.reader.mutation(native.setEnabled, { ...h.scope, ...write(), enabled: true })).rejects.toThrow(/FORBIDDEN/);
  await expect(h.reader.query(native.schedule, h.binding)).rejects.toThrow(/FORBIDDEN/);
  await expect(h.t.query(native.schedule, h.binding)).rejects.toThrow(/UNAUTHENTICATED/);
  await h.enableOwner();
  expect(await h.assign()).toBe(false);
  await h.setDevice(true, 0);
  expect(await h.t.mutation(native.assign, { ...h.target, deviceId: "unpaired" })).toBe(false);
  expect(await h.t.mutation(native.assign, { ...h.target, reminderRevision: 2 })).toBe(false);
  expect(await Promise.all([h.assign(), h.assign()])).toEqual([true, true]);
  expect(await h.schedule()).toEqual({ scope: { ...h.scope, userId: h.ownerId, ...device }, complete: true,
    grant: { enabled: true, active: true, deviceRevision: 1, grantRevision: 1 },
    rows: [{ publicId: h.occurrence.publicId, reminderRevision: 1, triggerAt: h.dueAt,
      state: "pending", dormant: false, route: "native", routeRevision: 1 }] });
  expect((await h.owner.query(native.schedule, { ...h.binding, subscriptionPublicId: "wrong" })).rows).toEqual([]);
});

test.each(["assigned", "released", "permission loss", "revoked and reapproved", "owner disabled"] as const)(
  "the same installation cannot receive web delivery after its native occurrence is %s", async condition => {
    const h = await pairedFixture();
    await h.enableOwner();
    await h.setDevice(true, 0);
    expect(await h.assign()).toBe(true);
    if (condition === "released") {
      await h.t.mutation(native.release, h.target);
      await h.t.mutation(native.release, h.target);
      expect(await h.assign()).toBe(false);
    } else if (condition === "permission loss" || condition === "revoked and reapproved") {
      await h.setDevice(false, 1);
      if (condition === "revoked and reapproved") await h.setDevice(true, 2);
    } else if (condition === "owner disabled") {
      await h.owner.mutation(native.setEnabled, { ...h.scope, ...write(1), enabled: false });
    }
    if (condition !== "assigned") expect((await h.schedule()).rows).toEqual([]);
    // A second installation still gets ordinary Web Push for this exact occurrence.
    await h.owner.mutation(api.register, { ...h.registration, deviceId: "browser", ...write(),
      subscription: { ...subscription, endpoint: endpoint + "-other" } });
    h.clock.mockReturnValue(h.dueAt + 1);
    const worker = anyApi.deliveryWorker;
    await h.t.mutation(worker.dispatch, { occurrenceId: h.occurrence._id });
    await h.t.mutation(worker.dispatch, { occurrenceId: h.occurrence._id });
    const afterDispatch = await h.owner.query(native.schedule, { ...h.binding, scheduleVersion: 2 });
    expect(afterDispatch.rows.map((row: { state: string }) => row.state)).toEqual(
      condition === "assigned" ? ["retain_armed"] : []);
    const [first] = await h.attempts();
    expect((await h.attempts()).map(row => row.deviceId)).toEqual(["browser"]);
    expect(await h.t.mutation(worker.claim, { attemptId: first._id })).not.toBeNull();
    await h.t.mutation(worker.finish, { attemptId: first._id, outcome: { kind: "retry", providerStatus: 429, retryAfterMs: 1_000 } });
    h.clock.mockReturnValue(h.dueAt + 2_000);
    const second = (await h.attempts()).find(row => row.attempt === 2)!;
    expect(await h.t.mutation(worker.claim, { attemptId: second._id })).not.toBeNull();
    h.clock.mockReturnValue(h.dueAt + 55_000);
    await h.t.mutation(worker.recover, { attemptId: second._id });
    expect((await h.attempts()).map(row => [row.deviceId, row.status])).toEqual([["browser", "failed"], ["browser", "uncertain"]]);
  });

test("assignment refuses the trigger boundary and any previous web attempt for the installation", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  h.clock.mockReturnValue(h.dueAt);
  expect(await h.assign()).toBe(false);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: h.occurrence._id });
  const [attempt] = await h.attempts();
  expect(await h.t.mutation(anyApi.deliveryWorker.claim, { attemptId: attempt._id })).not.toBeNull();
  h.clock.mockReturnValue(h.dueAt + 50_000);
  await h.t.mutation(anyApi.deliveryWorker.recover, { attemptId: attempt._id });
  expect(await h.assign()).toBe(false);
  // Retained historical attempts must still win if a stale pending record is encountered.
  await h.t.run(async ({ db }) => {
    await db.patch("reminderOccurrences", h.occurrence._id, { state: "pending", firedAt: undefined });
    await db.patch("reminders", h.occurrence.reminderId, { state: "pending", nextTriggerAt: h.dueAt });
  });
  h.clock.mockReturnValue(h.dueAt - 1);
  expect(await h.assign()).toBe(false);
  expect((await h.schedule()).rows).toEqual([]);
});

test("an armed server job still fires and rolls over a native-only recurring occurrence without recording a push", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  await h.owner.mutation(anyApi.reminders.update, { ...h.scope, ...write(1), publicId: h.created.targetPublicId,
    patch: { recurrence: { kind: "daily" } } });
  const row = (await h.occurrences()).find(row => row.reminderRevision === 2)!;
  expect(await h.t.mutation(native.assign, { ...h.target, occurrencePublicId: row.publicId, reminderRevision: 2 })).toBe(true);
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: row._id });
  expect((await h.reminder()).occurrence).toMatchObject({ state: "fired", firedAt: h.dueAt, deliveryState: "disabled" });
  expect(await h.attempts()).toEqual([]);
  expect((await h.system()).some(job => job.name.includes("rollover") && job.state.kind === "pending")).toBe(true);
  h.clock.mockReturnValue(h.dueAt + 300_000);
  expect(await h.t.mutation(anyApi.reminders.rollover, { ...h.scope, publicId: h.target.reminderPublicId,
    expectedRevision: 2, occurrencePublicId: row.publicId })).toMatchObject({ status: "advanced", revision: 3 });
  expect((await h.reminder()).occurrence.state).toBe("pending");
  expect((await h.owner.query(native.schedule, { ...h.binding, scheduleVersion: 2 })).rows).toEqual([]);
});

test("dispatch preserves only the armed native callback within the delivery window", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  expect(await h.assign()).toBe(true);
  const scheduleV2 = () => h.owner.query(native.schedule, { ...h.binding, scheduleVersion: 2 });
  const armed = await scheduleV2();
  expect(armed.scheduleVersion).toBe(2);
  expect(armed.rows[0].state).toBe("pending");
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: h.occurrence._id });
  expect((await h.reminder()).occurrence.state).toBe("fired");
  expect(await h.attempts()).toEqual([]);
  expect((await h.schedule()).rows[0].state).toBe("fired");
  const due = await scheduleV2();
  expect(due).toEqual({ ...armed, rows: [{ ...armed.rows[0], state: "retain_armed" }] });
  h.clock.mockReturnValue(h.dueAt + 299_999);
  expect(await scheduleV2()).toEqual(due);
  h.clock.mockReturnValue(h.dueAt + 300_000);
  expect((await scheduleV2()).rows).toEqual([]);
  h.clock.mockReturnValue(h.dueAt + 1);
  await h.t.mutation(native.release, h.target);
  expect((await scheduleV2()).rows).toEqual([]);
});

test("a historical or separately fired occurrence does not extend a native callback", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  expect(await h.assign()).toBe(true);
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.reminders.fireDue, { ...h.scope, publicId: h.target.reminderPublicId,
    occurrencePublicId: h.target.occurrencePublicId, expectedRevision: 1 });
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: h.occurrence._id });
  expect(await h.attempts()).toEqual([]);
  const result = await h.owner.query(native.schedule, { ...h.binding, scheduleVersion: 2 });
  expect(result.rows.map((row: { state: string }) => row.state)).toEqual(["fired"]);
});

test("stale queued and recovering web jobs cannot reveal provider details for a reserved occurrence", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  expect(await h.assign()).toBe(true);
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.reminders.fireDue, { ...h.scope, publicId: h.target.reminderPublicId,
    occurrencePublicId: h.target.occurrencePublicId, expectedRevision: 1 });
  const attemptId = await h.t.run(async ({ db }) => {
    const route = (await db.query("pushSubscriptions").unique())!;
    return db.insert("deliveryAttempts", { ...h.scope, ...recordVersion, publicId: "queued", occurrenceId: h.occurrence._id,
      occurrenceKey: h.occurrence.occurrenceKey, subscriptionId: route._id, subscriptionRevision: 1,
      userId: h.ownerId, deviceId: route.deviceId, channel: "web_push", attempt: 1, status: "scheduled", leaseUntil: h.dueAt + 45_000 });
  });
  // Even a contradictory historical row from an older worker must suppress planning.
  await h.t.run(async ({ db }) => {
    await db.patch("reminderOccurrences", h.occurrence._id, { state: "pending", firedAt: undefined });
    await db.patch("reminders", h.occurrence.reminderId, { state: "pending", nextTriggerAt: h.dueAt });
  });
  expect((await h.schedule()).rows).toEqual([]);
  await h.t.mutation(anyApi.reminders.fireDue, { ...h.scope, publicId: h.target.reminderPublicId,
    occurrencePublicId: h.target.occurrencePublicId, expectedRevision: 1 });
  expect(await h.t.mutation(anyApi.deliveryWorker.claim, { attemptId })).toBeNull();
  expect((await h.attempts())[0].status).toBe("cancelled");
  await h.t.run(({ db }) => db.patch("deliveryAttempts", attemptId, { status: "scheduled", leaseUntil: h.dueAt + 45_000 }));
  h.clock.mockReturnValue(h.dueAt + 46_000);
  await h.t.mutation(anyApi.deliveryWorker.recover, { attemptId });
  expect((await h.attempts()).map(row => row.status)).toEqual(["failed"]);
});

test("schedule invalidation covers reminder edits, rotated bindings and over-capacity reads", async () => {
  const h = await pairedFixture();
  await h.enableOwner();
  await h.setDevice(true, 0);
  expect(await h.assign()).toBe(true);
  await h.owner.mutation(anyApi.reminders.update, { ...h.scope, ...write(1), publicId: h.created.targetPublicId,
    patch: { title: "changed" } });
  expect(await h.schedule()).toMatchObject({ complete: true, rows: [] });
  expect(await h.assign()).toBe(false);
  const updated = (await h.occurrences()).find(row => row.reminderRevision === 2)!;
  expect(await h.t.mutation(native.assign, { ...h.target, occurrencePublicId: updated.publicId, reminderRevision: 2 })).toBe(true);
  await h.t.run(async ({ db }) => {
    const [route] = await db.query("nativeReminderRoutes").take(1);
    const { _id, _creationTime, ...fields } = route;
    for (let i = 0; i < 63; i++) await db.insert("nativeReminderRoutes", { ...fields, occurrencePublicId: "extra-" + i });
  });
  expect(await h.schedule()).toMatchObject({ complete: false, rows: [] });
  await h.owner.mutation(api.revoke, { ...h.scope, ...device, ...write(1) });
  await h.register(2);
  expect(await h.schedule()).toMatchObject({ grant: { active: false }, rows: [] });
  h.clock.mockReturnValue(h.dueAt);
  await h.t.mutation(anyApi.deliveryWorker.dispatch, { occurrenceId: updated._id });
  expect(await h.attempts()).toEqual([]);
});
