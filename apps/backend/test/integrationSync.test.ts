import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { recordVersion } from "./fixtures";
import { api } from "../convex/_generated/api";
import { completeOutlookReplacement } from "../convex/integrationSync";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

afterEach(() => vi.useRealTimers());

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
  } });
  const seed = await t.run(async ({ db }) => {
    const owner = await db.insert("users", {});
    const other = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, owner);
    const elsewhere = await ensurePersonalWorkspace(db, other);
    const connectionId = await db.insert("integrationConnections", {
      ...recordVersion, publicId: "outlook", userId: owner, workspaceId: workspace._id,
      provider: "outlook", accountId: "test", state: "active", scopeIds: ["calendar-a", "calendar-b"],
      requestedScopes: ["Calendars.ReadBasic"], grantedScopes: ["Calendars.ReadBasic"],
    });
    const secretId = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "synthetic", iv: "synthetic" });
    await db.patch(connectionId, { secretRef: secretId });
    return { owner, workspaceId: workspace._id, otherWorkspaceId: elsewhere._id, connectionId, secretId };
  });
  const args = { workspaceId: seed.workspaceId, connectionId: seed.connectionId, expectedConnectionRevision: 1,
    stream: "calendar_events" as const, scopeId: "calendar-a" };
  const read = () => t.query(anyApi.integrationSync.read, args);
  const record = (expectedCheckpointRevision: number, outcome: Record<string, unknown>, outlookWindow?: { startAt: number; endAt: number }) =>
    t.mutation(anyApi.integrationSync.record, { ...args, expectedCheckpointRevision, outcome,
      ...(outlookWindow && { outlookWindow }) });
  const retry = (expectedCheckpointRevision: number) =>
    t.mutation(anyApi.integrationSync.retry, { ...args, expectedCheckpointRevision });
  const rows = () => t.run(({ db }) => db.query("syncCheckpoints").collect());
  return { t, ...seed, args, read, record, retry, rows };
}

test("an owner can pause a noncritical import and keep using tasks and due reminders", async () => {
  const h = await setup();
  const owner = h.t.withIdentity({ subject: h.owner });
  const workspaceId = h.workspaceId;
  const connection = { workspaceId, publicId: "outlook" };
  await h.record(0, { kind: "success", cursor: "last-confirmed-page" });
  const before = await h.read();
  const reminder = await owner.mutation(api.reminders.create, {
    workspaceId, operationId: crypto.randomUUID(),
    reminder: { title: "Review fixture", dueAt: Date.now() + 1000, timezone: "UTC" },
  });

  const pause = await owner.mutation(api.connections.pause, { ...connection, expectedRevision: 1, operationId: crypto.randomUUID() });
  expect(await owner.query(api.connections.get, connection)).toMatchObject({ state: "paused", revision: pause.revision });
  await expect(h.t.mutation(anyApi.integrationSync.record, { ...h.args, expectedConnectionRevision: pause.revision,
    expectedCheckpointRevision: before.revision, outcome: { kind: "success", cursor: "premature" },
  })).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);

  const publicId = crypto.randomUUID();
  const created = await owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.create", publicId, title: "Manual planning" } });
  await owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.update", publicId, expectedRevision: created.revision, patch: { title: "Updated while paused" } } });
  expect(await owner.query(api.tasks.get, { workspaceId, publicId })).toMatchObject({ title: "Updated while paused", revision: 2 });
  vi.setSystemTime(Date.now() + 2000);
  expect(await owner.query(api.reminders.due, { workspaceId })).toMatchObject({
    deliveryEnabled: false, items: [{ publicId: reminder.targetPublicId, overdue: true }],
  });

  const resumed = await owner.mutation(api.connections.resume, { ...connection, expectedRevision: pause.revision, operationId: crypto.randomUUID() });
  const readArgs = { ...h.args, expectedConnectionRevision: resumed.revision };
  expect(await h.t.query(anyApi.integrationSync.read, readArgs)).toEqual(before);
  await h.t.mutation(anyApi.integrationSync.record, { ...readArgs, expectedCheckpointRevision: before.revision,
    outcome: { kind: "success", cursor: "next-confirmed-page" } });
  expect(await h.t.query(anyApi.integrationSync.read, readArgs)).toMatchObject({ cursor: "next-confirmed-page", revision: before.revision + 1 });
});

test("checkpoint CAS prevents cursor regression and isolates calendars on the same connection", async () => {
  const h = await setup();
  expect(await h.read()).toEqual({ revision: 0, cursor: null, state: "ready", retryAt: null });
  const results = await Promise.allSettled([h.record(0, { kind: "success", cursor: "x" }), h.record(0, { kind: "success", cursor: "y" })]);
  expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
  expect(await h.rows()).toHaveLength(1);
  const first = await h.read();
  expect(["x", "y"]).toContain(first.cursor);
  expect(first.revision).toBe(1);
  await expect(h.record(0, { kind: "success", cursor: null })).rejects.toThrow(/REVISION_CONFLICT/);
  expect(await h.read()).toEqual(first);
  expect(await h.t.query(anyApi.integrationSync.read, { ...h.args, scopeId: "calendar-b" })).toMatchObject({ revision: 0, cursor: null });
  await h.record(1, { kind: "success", cursor: null });
  expect(await h.read()).toMatchObject({ revision: 2, cursor: null });
});

test("rate limits and transient failures preserve progress and stop automatic retries", async () => {
  const h = await setup();
  await h.record(0, { kind: "success", cursor: "opaque-cursor" });
  for (let failure = 1; failure <= 5; failure++) {
    await h.record(failure, failure === 1 ? { kind: "rate_limited", retryAfterMs: 75_000 } : { kind: "transient" });
    const status = await h.read();
    expect(status.cursor).toBe("opaque-cursor");
    if (failure < 5) {
      expect(status.state).toBe("deferred");
      const [{ lastErrorAt }] = await h.rows();
      expect(status.retryAt - lastErrorAt!).toBe(failure === 1 ? 75_000 : 30_000 * 2 ** (failure - 1));
      vi.setSystemTime(status.retryAt - 1000);
      await expect(h.record(status.revision, { kind: "success", cursor: "early" })).rejects.toThrow(/SYNC_DEFERRED/);
      await expect(h.retry(status.revision)).rejects.toThrow();
      vi.setSystemTime(status.retryAt);
      expect(await h.read()).toMatchObject({ state: "ready" });
    } else {
      expect(status).toMatchObject({ state: "exhausted", retryAt: null });
    }
  }
  const stopped = await h.read();
  await expect(h.record(stopped.revision, { kind: "success", cursor: null })).rejects.toThrow(/SYNC_EXHAUSTED/);
  await h.retry(stopped.revision);
  const resumed = await h.read();
  expect(resumed).toMatchObject({ revision: stopped.revision + 1, cursor: "opaque-cursor", state: "ready" });
  await h.record(resumed.revision, { kind: "success", cursor: "next" });
  const [complete] = await h.rows();
  expect(complete).toMatchObject({ lastSuccessAt: complete.updatedAt, cursor: "next" });
  expect(complete.lastError).toBeUndefined();
});

test("a provider auth failure fences all streams and conflicting workers cannot advance cursors", async () => {
  const h = await setup();
  await h.record(0, { kind: "success", cursor: "opaque" });
  await h.record(1, { kind: "unauthorized" });
  expect(await h.t.run(({ db }) => db.get(h.connectionId))).toMatchObject({ state: "reauthorization_required", revision: 2 });
  expect((await h.rows())[0]).toMatchObject({ cursor: "opaque", lastError: { code: "unauthorized" } });
  await expect(h.record(2, { kind: "success", cursor: "late" })).rejects.toThrow();
  await expect(h.t.query(anyApi.integrationSync.read, { ...h.args, scopeId: "calendar-b", expectedConnectionRevision: 2 })).rejects.toThrow();
});

test("a page checkpoint rolls back with the adapter mutation", async () => {
  const h = await setup();
  await expect(h.t.run(async ctx => {
    await ctx.runMutation(anyApi.integrationSync.record, { ...h.args, expectedCheckpointRevision: 0,
      outcome: { kind: "success", cursor: "uncommitted" } });
    throw new Error("synthetic page rejected");
  })).rejects.toThrow(/synthetic page rejected/);
  expect(await h.rows()).toHaveLength(0);
});

test("read and write require the active consent, selected scope, owner membership, and matching sealed record", async () => {
  const h = await setup();
  for (const overrides of [{ workspaceId: h.otherWorkspaceId }, { stream: "assigned_issues" }, { scopeId: "other" }, { expectedConnectionRevision: 0 }]) {
    const args = { ...h.args, ...overrides };
    await expect(h.t.query(anyApi.integrationSync.read, args)).rejects.toThrow();
    await expect(h.t.mutation(anyApi.integrationSync.record, { ...args, expectedCheckpointRevision: 0, outcome: { kind: "success", cursor: "x" } })).rejects.toThrow();
  }
  for (const state of ["paused", "disconnected", "reauthorization_required"] as const) {
    await h.t.run(({ db }) => db.patch(h.connectionId, { state }));
    await expect(h.read()).rejects.toThrow();
  }
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "active", grantedScopes: ["Mail.Read"] }));
  await expect(h.read()).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.connectionId, { grantedScopes: ["Calendars.ReadBasic"], secretRef: "foreign" }));
  await expect(h.read()).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.connectionId, { secretRef: h.secretId }));
  await h.t.run(async ({ db }) => {
    const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", h.workspaceId).eq("userId", h.owner)).unique();
    await db.delete(membership!._id);
  });
  await expect(h.record(0, { kind: "transient" })).rejects.toThrow();
  expect(await h.rows()).toHaveLength(0);
});

test("malformed or permissive outcomes cannot store raw errors or oversize resume data", async () => {
  const h = await setup();
  for (const outcome of [{ kind: "provider-response", detail: "private" }, { kind: "transient", message: "private" },
    { kind: "success", cursor: "x".repeat(16_385) }, { kind: "rate_limited", retryAfterMs: -1 }]) {
    await expect(h.record(0, outcome)).rejects.toThrow();
  }
  expect(await h.rows()).toHaveLength(0);
  const longDelay = 7 * 24 * 60 * 60_000;
  await h.record(0, { kind: "rate_limited", retryAfterMs: longDelay });
  const [checkpoint] = await h.rows(), earliest = checkpoint.lastErrorAt! + longDelay;
  expect(await h.read()).toMatchObject({ state: "exhausted", retryAt: earliest });
  expect(checkpoint.lastError).toEqual({ code: "rate_limited" });
  await expect(h.retry(1)).rejects.toThrow(/SYNC_DEFERRED/);
  vi.setSystemTime(earliest);
  await h.retry(1);
  expect(await h.read()).toMatchObject({ state: "ready" });
});

const window = { startAt: 0, endAt: 31_622_400_000 }; // 366 days
const shiftedWindow = { startAt: 1, endAt: window.endAt + 1 };
const saved = { kind: "success", cursor: "saved" };

test("an Outlook stream pins valid bounds once and refuses retroactive bounds", async () => {
  const h = await setup();
  for (const invalid of [{ ...window, startAt: 0.5 }, { ...window, endAt: 0 }, { ...window, endAt: -1 },
    { ...window, endAt: window.endAt + 1 }, { startAt: 8.65e15, endAt: 8.65e15 + 1 }]) {
    await expect(h.record(0, saved, invalid)).rejects.toThrow();
  }
  expect(await h.rows()).toHaveLength(0);
  await h.record(0, saved, window);
  expect(await h.read()).toMatchObject({ outlookWindow: window, revision: 1 });
  await expect(h.record(1, saved, shiftedWindow)).rejects.toThrow(/OUTLOOK_WINDOW/);
  await h.record(1, { ...saved, cursor: "continued" });
  expect(await h.read()).toMatchObject({ outlookWindow: window, revision: 2, cursor: "continued" });

  const other = { ...h.args, scopeId: "calendar-b", expectedCheckpointRevision: 0 };
  await h.t.mutation(anyApi.integrationSync.record, { ...other, outcome: saved });
  await expect(h.t.mutation(anyApi.integrationSync.record, { ...other, expectedCheckpointRevision: 1,
    outcome: saved, outlookWindow: window })).rejects.toThrow(/OUTLOOK_WINDOW/);
  const expiry = { ...other, expectedCheckpointRevision: 1, accountId: "test", requestCursor: "saved" };
  await h.t.mutation(anyApi.integrationSync.expireOutlookCursor, expiry);
  await expect(h.t.run(({ db }) => completeOutlookReplacement(db, { ...expiry, expectedCheckpointRevision: 2,
    outlookWindow: window, nextCursor: "unproven" }))).rejects.toThrow(/OUTLOOK_WINDOW/);
});

test("only recovery of the expired cursor and its exact view advances last success", async () => {
  const h = await setup();
  await h.record(0, saved, window);
  const args = { ...h.args, expectedCheckpointRevision: 1, accountId: "test", requestCursor: "saved", outlookWindow: window };
  const replacement = { ...args, nextCursor: "new" };
  await expect(h.t.run(({ db }) => completeOutlookReplacement(db, replacement))).rejects.toThrow();
  vi.setSystemTime(2_000_000);
  for (const overrides of [{ scopeId: "calendar-b" }, { accountId: "another" }, { requestCursor: "superseded" },
    { expectedCheckpointRevision: 0 }, { outlookWindow: undefined }, { outlookWindow: shiftedWindow }]) {
    await expect(h.t.mutation(anyApi.integrationSync.expireOutlookCursor, { ...args, ...overrides })).rejects.toThrow();
  }
  expect(await h.t.mutation(anyApi.integrationSync.expireOutlookCursor, args)).toEqual({ revision: 2 });
  expect(await h.read()).toMatchObject({ cursor: "saved", revision: 2, state: "resync_required", outlookWindow: window });
  expect((await h.rows())[0].outlookRecoveryOwnerId).toBe(h.owner);
  const status = await h.t.withIdentity({ subject: h.owner }).query(api.connections.checkpoints, {
    workspaceId: h.workspaceId, publicId: "outlook", paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(status.page).toEqual([{ publicId: (await h.rows())[0].publicId, revision: 2,
    state: "resync_required", lastSuccessAt: 1_000_000, lastErrorAt: 2_000_000, hasError: true, retryAt: null }]);
  await expect(h.record(2, saved)).rejects.toThrow(/RESYNC_REQUIRED/);
  await expect(h.retry(2)).rejects.toThrow();
  const exact = { ...replacement, expectedCheckpointRevision: 2 };
  for (const overrides of [{ expectedCheckpointRevision: 1 }, { accountId: "another" }, { requestCursor: "other" },
    { outlookWindow: shiftedWindow }, { nextCursor: "saved" }, { scopeId: "calendar-b" }]) {
    await expect(h.t.run(({ db }) => completeOutlookReplacement(db, { ...exact, ...overrides }))).rejects.toThrow();
  }
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  await expect(h.t.run(({ db }) => completeOutlookReplacement(db, exact))).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "active", grantedScopes: [] }));
  await expect(h.t.run(({ db }) => completeOutlookReplacement(db, exact))).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  await h.t.run(({ db }) => db.patch(h.connectionId, { grantedScopes: ["Calendars.ReadBasic"] }));
  vi.setSystemTime(3_000_000);
  expect(await h.t.run(({ db }) => completeOutlookReplacement(db, exact))).toEqual({ revision: 3 });
  expect(await h.read()).toEqual({ cursor: "new", state: "ready", revision: 3, outlookWindow: window, retryAt: null });
  expect((await h.rows())[0].lastSuccessAt).toBe(3_000_000);
  expect((await h.rows())[0].lastError).toBeUndefined();
  expect((await h.rows())[0].outlookRecoveryOwnerId).toBeUndefined();
});

test("a provider's retry budget applies to marking expiry and to the subsequent recovery", async () => {
  const h = await setup();
  await h.record(0, saved, window);
  await h.record(1, { kind: "rate_limited", retryAfterMs: 60_000 });
  const expiry = { ...h.args, accountId: "test", expectedCheckpointRevision: 2, requestCursor: "saved", outlookWindow: window };
  await expect(h.t.mutation(anyApi.integrationSync.expireOutlookCursor, expiry)).rejects.toThrow(/SYNC_DEFERRED/);
  vi.setSystemTime((await h.read()).retryAt);
  await h.t.mutation(anyApi.integrationSync.expireOutlookCursor, expiry);
  const longDelay = 2 * 86_400_000;
  await h.record(3, { kind: "rate_limited", retryAfterMs: longDelay });
  const earliest = (await h.rows())[0].lastErrorAt! + longDelay;
  expect(await h.read()).toMatchObject({ state: "resync_required", retryExhausted: true, retryAt: earliest });
  const publicHealth = () => h.t.withIdentity({ subject: h.owner }).query(api.connections.checkpoints, {
    workspaceId: h.workspaceId, publicId: "outlook", paginationOpts: { cursor: null, numItems: 10 },
  });
  expect((await publicHealth()).page[0]).toMatchObject({ state: "resync_required", retryExhausted: true });
  const exact = { ...expiry, expectedCheckpointRevision: 4, nextCursor: "new" };
  await expect(h.t.run(({ db }) => completeOutlookReplacement(db, exact))).rejects.toThrow(/SYNC_EXHAUSTED/);
  await expect(h.retry(4)).rejects.toThrow(/SYNC_DEFERRED/);
  vi.setSystemTime(earliest);
  await h.retry(4);
  expect(await h.read()).toMatchObject({ state: "resync_required", cursor: "saved", revision: 5 });
  expect((await publicHealth()).page[0]).not.toHaveProperty("retryExhausted");
  await expect(h.record(5, saved)).rejects.toThrow(/RESYNC_REQUIRED/);
  await h.t.run(({ db }) => completeOutlookReplacement(db, { ...exact, expectedCheckpointRevision: 5 }));
  expect(await h.read()).toMatchObject({ state: "ready", cursor: "new" });
});
