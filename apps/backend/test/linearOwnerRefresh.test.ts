import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { defineAssignedIssuesPoll, type ReadAssignedIssues } from "../convex/model/linearAssignedPoll";
import { LinearRenewalRateLimit } from "../convex/model/linearOAuth";
import { sealProviderTokens, type ProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

const storageKey = "AQ".padEnd(43, "A");
const ready = { checkpointRevision: 0, refreshState: "ready", hasNextPage: false };
const cursor = "opaque-position+/=";
const page = (endCursor: string | null) => ({ kind: "page" as const, graphPage: { data: { viewer: { id: "viewer",
  assignedIssues: { nodes: [], pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } } });

async function setup(tokens: ProviderTokens = { accessToken: "synthetic-access" },
  renew?: (refreshToken: string, accountId: string) => Promise<ProviderTokens>) {
  vi.useFakeTimers();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", storageKey);
  const read = vi.fn<ReadAssignedIssues>().mockResolvedValue(page(null));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/connectionFilters.ts": () => import("../convex/connectionFilters"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/linearPoll.ts": async () => ({ pollAssignedIssues: defineAssignedIssuesPoll(read, renew) }),
  } });
  const { connection, preferencesId, readerId } = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const readerId = await db.insert("users", {});
    await db.insert("memberships", { ...recordVersion, publicId: "reader", workspaceId, userId: readerId, role: "reader" });
    const id = await db.insert("integrationConnections", { ...recordVersion, publicId: "source", workspaceId, userId,
      provider: "linear", accountId: "viewer", requestedScopes: ["read"], scopeIds: ["a", "b", "global-only", "account-only"],
      state: "reauthorization_required" });
    const preferencesId = await db.insert("preferences", { ...recordVersion, publicId: "preferences", workspaceId, userId,
      timezone: "UTC", workHours: [], autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [
        { provider: "linear", scopeIds: ["a", "b", "global-only", "unconsented"] },
        { provider: "linear", connectionId: id, scopeIds: ["a", "b", "account-only", "unconsented"] },
      ] });
    return { connection: (await db.get(id))!, preferencesId, readerId };
  });
  const { workspaceId } = connection;
  const envelope = await sealProviderTokens(connection, 1, tokens);
  await t.mutation(internal.integrationSecrets.store, { workspaceId, connectionId: connection._id, ...envelope,
    provider: "linear", accountId: "viewer", grantedScopes: ["read"], expectedConnectionRevision: 1, expectedSecretRevision: 0 });
  const client = t.withIdentity({ subject: connection.userId });
  const target = { workspaceId, publicId: connection.publicId };
  const args = { ...target, teamId: "a", expectedRevision: 2, expectedCheckpointRevision: 0 };
  const refresh = (override = {}) => client.mutation(anyApi.connections.refreshLinearTeam,
    { ...args, operationId: crypto.randomUUID(), ...override });
  const list = () => client.query(anyApi.connections.linearTeams, target);
  const jobs = () => t.run(({ db }) => db.system.query("_scheduled_functions").collect());
  const finish = () => t.finishAllScheduledFunctions(() => vi.runAllTimers());
  const set = (intervalHours: number, expectedCadenceRevision: number, expectedCheckpointRevision: number, extra = {}) =>
    client.mutation(anyApi.connections.setLinearCadence, { ...args, intervalHours, expectedCadenceRevision, expectedCheckpointRevision,
      operationId: crypto.randomUUID(), ...extra });
  const drain = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(5);
    await t.finishInProgressScheduledFunctions();
  };
  const row = () => t.run(({ db }) => db.query("syncCheckpoints").unique());
  return { t, client, connection, preferencesId, reader: t.withIdentity({ subject: readerId }), target, args,
    refresh, list, jobs, finish, read, set, drain, row };
}

test("one owner command queues one page for the selected team and replays its receipt after the page commits", async () => {
  const h = await setup();
  h.read.mockResolvedValueOnce(page(cursor));
  expect(await h.list()).toEqual(["a", "b"].map(teamId => ({ teamId, ...ready })));
  const operationId = crypto.randomUUID();
  const [receipt] = await Promise.all([h.refresh({ operationId }), h.refresh()]);
  expect(await h.list()).toEqual([{ teamId: "a", ...ready, refreshState: "queued" }, { teamId: "b", ...ready }]);
  expect(await h.jobs()).toHaveLength(1);
  await h.finish();
  const status = { teamId: "a", checkpointRevision: 1, refreshState: "ready", hasNextPage: true, lastSuccessAt: expect.any(Number) };
  expect(await h.list()).toEqual([status, { teamId: "b", ...ready }]);
  expect(await h.refresh({ operationId })).toEqual(receipt);
  await expect(h.refresh()).rejects.toThrow("REVISION_CONFLICT");
  await expect(h.refresh({ operationId, teamId: "b" })).rejects.toThrow("OPERATION_ID_CONFLICT");
  expect(await h.jobs()).toHaveLength(1);
  expect(h.read.mock.calls.map(([request]) => request)).toEqual([{ accountId: "viewer", teamId: "a", after: null, first: 50 }]);
  await h.refresh({ expectedCheckpointRevision: 1 });
  await h.finish();
  expect(h.read.mock.calls[1][0].after).toBe(cursor);
  expect((await h.list())[0]).toEqual({ ...status, checkpointRevision: 2, hasNextPage: false, lastCompleteScanAt: expect.any(Number) });
});

test("a second team waiting on a renewal keeps its requested page and retry budget", async () => {
  const renew = vi.fn(async () => {
    // A second team starts after the first claim committed and before the successor is sealed.
    await h.refresh({ teamId: "b" });
    const scope = { workspaceId: h.target.workspaceId, connectionId: h.connection._id,
      teamId: "b", expectedConnectionRevision: 2, expectedCheckpointRevision: 0 };
    const result = await h.t.action(internal.linearPoll.pollAssignedIssues, scope);
    expect(result).toMatchObject({ state: "deferred" });
    expect(await h.t.action(internal.linearPoll.pollAssignedIssues, scope)).toEqual(result);
    return { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 600_000 };
  });
  const h = await setup({ accessToken: "expired", refreshToken: "refresh", expiresAt: 1 }, renew);
  await h.refresh();
  await h.drain();
  const [first, second] = await h.list();
  expect(first).toMatchObject({ refreshState: "ready", checkpointRevision: 1 });
  expect(second).toMatchObject({ refreshState: "queued", checkpointRevision: 0 });
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(1);
  await h.finish();
  expect((await h.list())[1]).toMatchObject({ refreshState: "ready", checkpointRevision: 1, lastSuccessAt: expect.any(Number) });
  expect(h.read.mock.calls.map(([request, token]) => [request.teamId, token])).toEqual([["a", "new-access"], ["b", "new-access"]]);
  expect(renew).toHaveBeenCalledTimes(1);
});

test("another team's automatic read honors the shared token cooldown and can still be canceled", async () => {
  const renew = vi.fn(async () => { throw new LinearRenewalRateLimit(180_000); });
  const h = await setup({ accessToken: "expired", refreshToken: "refresh", expiresAt: 1 }, renew);
  await h.refresh();
  await h.drain();
  expect((await h.list())[0]).toMatchObject({ refreshState: "deferred", checkpointRevision: 1 });
  await h.set(1, 0, 0, { teamId: "b" });
  await h.drain();
  expect((await h.list())[1]).toMatchObject({ refreshState: "queued", checkpointRevision: 0, cadence: { intervalHours: 1 } });
  await h.set(0, 1, 0, { teamId: "b" });
  await h.drain(180_000);
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(0);
  expect(renew).toHaveBeenCalledTimes(1);
  expect(h.read).not.toHaveBeenCalled();
});

test("team scan completion survives intermediate pages and failed reads until the verified terminal page commits", async () => {
  const h = await setup();
  const scope = { workspaceId: h.target.workspaceId, connectionId: h.connection._id, expectedConnectionRevision: 2, teamId: "a" };
  const apply = (expectedCheckpointRevision: number, requestCursor: string | null, next: string | null) =>
    h.t.mutation(internal.linearSync.applyGraphPage, { ...scope, expectedCheckpointRevision, requestCursor, graphPage: page(next).graphPage });
  await apply(0, null, null);
  const first = (await h.list())[0].lastSuccessAt;
  expect((await h.list())[0].lastCompleteScanAt).toBe(first);
  vi.setSystemTime(first + 1000);
  await apply(1, null, cursor);
  const partial = (await h.list())[0];
  expect(partial).toMatchObject({ hasNextPage: true, lastCompleteScanAt: first });
  expect(partial.lastSuccessAt).toBeGreaterThan(first);
  await h.t.mutation(internal.integrationSync.record, { workspaceId: scope.workspaceId, connectionId: scope.connectionId,
    expectedConnectionRevision: 2, expectedCheckpointRevision: 2, scopeId: scope.teamId, stream: "assigned_issues", outcome: { kind: "transient" } });
  const delayed = (await h.list())[0];
  expect(delayed).toMatchObject({ hasNextPage: true, refreshState: "deferred", lastCompleteScanAt: first });
  vi.setSystemTime(delayed.retryAt + 1);
  await expect(apply(3, "wrong", null)).rejects.toThrow("LINEAR_CHECKPOINT_CONFLICT");
  await apply(3, cursor, "final-page");
  expect((await h.list())[0].lastCompleteScanAt).toBe(first);
  vi.setSystemTime(delayed.retryAt + 1000);
  await apply(4, "final-page", null);
  const [complete, otherTeam] = await h.list();
  expect(complete).toMatchObject({ hasNextPage: false, lastCompleteScanAt: complete.lastSuccessAt });
  expect(complete.lastCompleteScanAt).toBeGreaterThan(first);
  expect(otherTeam).not.toHaveProperty("lastCompleteScanAt");
});

test.each(["unbound page", "direct success", "selection change"])("%s interrupts scan continuity", async reason => {
  const h = await setup();
  const scope = { workspaceId: h.target.workspaceId, connectionId: h.connection._id, expectedConnectionRevision: 2 };
  const apply = (expectedCheckpointRevision: number, requestCursor: string | null | undefined, cursor: string | null) =>
    h.t.mutation(internal.linearSync.applyPage, { ...scope, teamId: "a", viewerId: "viewer", changes: [],
      expectedCheckpointRevision, requestCursor, cursor });
  await apply(0, null, null);
  const first = (await h.list())[0].lastSuccessAt;
  expect((await h.list())[0].lastCompleteScanAt).toBe(first);
  vi.setSystemTime(first + 1000);
  await apply(1, null, cursor);
  let revision = 2, next = cursor;
  if (reason === "selection change") {
    await h.client.mutation(anyApi.connectionFilters.update, { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID(),
      selectedTeamIds: ["a"], excludedIssueIds: ["new-exclusion"] });
    scope.expectedConnectionRevision = 3;
    expect((await h.list())[0]).not.toHaveProperty("lastCompleteScanAt");
  } else {
    next = "unverified-checkpoint";
    if (reason === "direct success") {
      await h.t.mutation(internal.integrationSync.record, { ...scope, expectedCheckpointRevision: revision,
        scopeId: "a", stream: "assigned_issues", outcome: { kind: "success", cursor: next } });
    } else await apply(revision, undefined, next);
    revision++;
  }
  await apply(revision, next, null);
  if (reason === "selection change") expect((await h.list())[0]).not.toHaveProperty("lastCompleteScanAt");
  else expect((await h.list())[0].lastCompleteScanAt).toBe(first);
  await apply(revision + 1, null, null);
  const final = (await h.list())[0];
  expect(final.lastCompleteScanAt).toBe(final.lastSuccessAt);
  expect(final.lastCompleteScanAt).toBeGreaterThan(first);
});

test("resuming a legacy cursor cannot establish scan completion until a fresh first page", async () => {
  const h = await setup();
  await h.t.run(({ db }) => db.insert("syncCheckpoints", { ...recordVersion, publicId: "legacy", workspaceId: h.target.workspaceId,
    connectionId: h.connection._id, stream: "assigned_issues:a", cursor, lastSuccessAt: 100 }));
  const apply = (expectedCheckpointRevision: number, requestCursor: string | null) =>
    h.t.mutation(internal.linearSync.applyGraphPage, { workspaceId: h.target.workspaceId, connectionId: h.connection._id,
      expectedConnectionRevision: 2, teamId: "a", expectedCheckpointRevision, requestCursor, graphPage: page(null).graphPage });
  expect((await h.list())[0]).not.toHaveProperty("lastCompleteScanAt");
  await apply(1, cursor);
  expect((await h.list())[0]).not.toHaveProperty("lastCompleteScanAt");
  await apply(2, null);
  const fresh = (await h.list())[0];
  expect(fresh.lastCompleteScanAt).toBe(fresh.lastSuccessAt);
});

test("owner access, current consent, matching secrets, filters and connection revision guard refreshes", async () => {
  const h = await setup();
  for (const client of [h.t, h.reader]) {
    await expect(client.query(anyApi.connections.linearTeams, h.target)).rejects.toThrow();
    await expect(client.mutation(anyApi.connections.refreshLinearTeam, { ...h.args, operationId: crypto.randomUUID() })).rejects.toThrow();
  }
  for (const teamId of ["global-only", "account-only", "unconsented"]) await expect(h.refresh({ teamId })).rejects.toThrow();
  await expect(h.refresh({ expectedRevision: 1 })).rejects.toThrow("REVISION_CONFLICT");
  await h.t.run(({ db }) => db.patch(h.connection._id, { state: "paused" }));
  expect((await h.list())[0]).toEqual({ teamId: "a", ...ready, refreshState: "unavailable" });
  await expect(h.refresh()).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.connection._id, { state: "active", grantedScopes: [] }));
  expect(await h.list()).toEqual([]);
  await expect(h.refresh()).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.connection._id, { grantedScopes: ["read"], secretRef: "stale" }));
  expect(await h.list()).toEqual([]);
  await expect(h.refresh()).rejects.toThrow();
  expect(await h.jobs()).toHaveLength(0);
});

test("rate limits and exhaustion keep the cursor and prevent new jobs", async () => {
  const h = await setup();
  h.read.mockResolvedValueOnce(page(cursor)).mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 60_000 });
  await h.refresh();
  await h.finish();
  await h.refresh({ expectedCheckpointRevision: 1 });
  await h.finish();
  const blocked = { teamId: "a", checkpointRevision: 2, refreshState: "deferred", hasNextPage: true,
    lastSuccessAt: expect.any(Number), retryAt: expect.any(Number) };
  expect((await h.list())[0]).toEqual(blocked);
  await expect(h.refresh({ expectedCheckpointRevision: 2 })).rejects.toThrow();
  await h.t.run(async ({ db }) => {
    const row = (await db.query("syncCheckpoints").unique())!;
    expect(row.cursor).toBe(cursor);
    await db.patch(row._id, { consecutiveFailures: 5 });
  });
  expect((await h.list())[0]).toEqual({ ...blocked, refreshState: "exhausted" });
  await expect(h.refresh({ expectedCheckpointRevision: 2 })).rejects.toThrow();
  expect(await h.jobs()).toHaveLength(2);
});

test("withdrawing selection fences queued reads and replay, then the owner can retry a failed job", async () => {
  const h = await setup();
  const operationId = crypto.randomUUID();
  await h.refresh({ operationId });
  await h.t.run(({ db }) => db.patch(h.preferencesId, { importFilters: [{ provider: "linear", scopeIds: ["b"] }] }));
  expect(await h.list()).toEqual([{ teamId: "b", ...ready }]);
  await expect(h.refresh({ operationId })).rejects.toThrow();
  await h.finish();
  expect(h.read).not.toHaveBeenCalled();
  expect((await h.jobs())[0].state.kind).toBe("failed");
  await h.t.run(({ db }) => db.patch(h.preferencesId, { importFilters: [{ provider: "linear", scopeIds: ["a"] }] }));
  expect(await h.list()).toEqual([{ teamId: "a", ...ready }]);
  await h.refresh();
  await h.finish();
  expect(h.read).toHaveBeenCalledTimes(1);
});

const hour = 3_600_000;

test.each(["held", "expired", "stale revision", "previous owner", "cancelled wake"] as const)(
  "owner enrollment from a restored Linear checkpoint with a %s cadence", async condition => {
    const h = await setup();
    h.read.mockResolvedValueOnce(page(cursor));
    await h.refresh();
    await h.finish();
    vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
    await h.set(6, 0, 1);
    const row = (await h.row())!, saved = row.linearCadence!;
    const deadline = saved.nextAt!;
    let wakeJobId = saved.wakeJobId!;
    await h.t.run(({ scheduler }) => scheduler.cancel(wakeJobId));
    if (condition !== "cancelled wake") {
      await expect(h.t.run(async ({ scheduler }) => {
        wakeJobId = await scheduler.runAt(deadline, internal.connections.wakeLinearCadence,
          { checkpointId: row._id, cadenceRevision: 1, dueAt: deadline });
        throw new Error("Omit scheduler row");
      })).rejects.toThrow("Omit scheduler row");
      await h.t.run(async ({ db }) => {
        const ownerId = condition === "previous owner" ? await db.insert("users", {}) : saved.ownerId;
        await db.patch(row._id, { linearCadence: { ...saved, wakeJobId, ownerId,
          connectionRevision: condition === "stale revision" ? 1 : saved.connectionRevision } });
      });
    }
    vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
    if (condition === "expired") vi.setSystemTime(deadline);
    expect((await h.list())[0].cadence).toEqual({ intervalHours: 0, revision: 1 });
    await h.set(6, 1, 1);
    const pending = (await h.jobs()).filter(job => job.state.kind === "pending");
    expect((await h.row())?.cursor).toBe(cursor);
    if (condition === "held") {
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ name: expect.stringContaining("wakeLinearCadence"), scheduledTime: deadline });
      await h.drain(deadline - Date.now() + 5);
    } else {
      expect(pending).toHaveLength(2);
      await h.drain();
    }
    expect(h.read.mock.calls.map(([request]) => request.after)).toEqual([null, cursor]);
  });

test("usage pressure enrolls a team without reading, preserves a manual page and resumes at its cursor", async () => {
  const h = await setup();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  const now = Date.now();
  await h.set(1, 0, 0);
  await h.set(1, 1, 0);
  const first = (await h.list())[0].cadence;
  expect(first).toMatchObject({ revision: 1, intervalHours: 1, usageDeferred: true });
  expect(first.nextAt).toBeGreaterThanOrEqual(now + 24 * hour);
  expect(first.nextAt).toBeLessThan(now + 24 * hour + 10);
  expect(await h.jobs()).toHaveLength(1);
  h.read.mockResolvedValueOnce(page(cursor));
  await h.refresh();
  await h.drain();
  const before = (await h.row())!;
  expect(before.cursor).toBe(cursor);
  await h.drain(first.nextAt - Date.now() + 5);
  expect(h.read).toHaveBeenCalledTimes(1);
  const current = (await h.list())[0].cadence;
  expect(current.usageDeferred).toBe(true);
  expect(current.nextAt).toBeGreaterThanOrEqual(first.nextAt + 24 * hour);
  expect(current.nextAt).toBeLessThan(first.nextAt + 24 * hour + 10);
  expect((await h.row())!).toMatchObject({ cursor, revision: before.revision, linearScan: before.linearScan });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
  expect((await h.list())[0].cadence).toEqual(current);
  await h.set(6, 1, 1);
  expect((await h.list())[0].cadence).toEqual({ ...current, revision: 2, intervalHours: 6 });
  await h.drain(current.nextAt - Date.now() + 5);
  expect(h.read.mock.calls.map(([r]) => r.after)).toEqual([null, cursor]);
  const resumed = (await h.list())[0].cadence;
  expect(resumed).toEqual({ revision: 2, intervalHours: 6, nextAt: expect.any(Number) });
  expect(resumed.nextAt).toBeGreaterThanOrEqual(current.nextAt + 6 * hour);
  expect(resumed.nextAt).toBeLessThan(current.nextAt + 6 * hour + 10);
});

test("a queued automatic team read observes pressure while a coalesced explicit refresh can run", async () => {
  const h = await setup();
  await h.set(6, 0, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.drain();
  expect(h.read).not.toHaveBeenCalled();
  expect((await h.list())[0]).toMatchObject({ checkpointRevision: 0, refreshState: "ready", cadence: { usageDeferred: true } });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
  await h.set(0, 1, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "");
  await h.set(6, 2, 0);
  await h.refresh();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.drain();
  expect(h.read).toHaveBeenCalledTimes(1);
});

test("a queued team read honors a saved deferral after the operator clears pressure", async () => {
  const h = await setup();
  await h.set(1, 0, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.set(6, 1, 0);
  const held = (await h.row())!.linearCadence;
  expect(held?.usageDeferred).toBe(true);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "");
  await h.drain();
  expect(h.read).not.toHaveBeenCalled();
  expect((await h.row())!.linearCadence).toEqual(held);
  await h.refresh();
  await h.drain();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.row())!.linearCadence).toEqual(held);
});

test("owner enrollment imports one page per interval and stops on request", async () => {
  const h = await setup(), operationId = crypto.randomUUID();
  h.read.mockResolvedValueOnce(page(cursor));
  const receipt = await h.set(1, 0, 0, { operationId });
  expect(await h.set(1, 0, 0, { operationId })).toEqual(receipt);
  await expect(h.set(6, 0, 0)).rejects.toThrow("REVISION_CONFLICT");
  const [first, other] = await h.list();
  expect(first.cadence).toEqual({ revision: 1, intervalHours: 1, nextAt: expect.any(Number) });
  expect(other.cadence).toBeUndefined();
  await h.drain();
  expect(h.read.mock.calls.map(([r]) => r.after)).toEqual([null]);
  await h.drain(first.cadence.nextAt - Date.now() + 5);
  expect(h.read.mock.calls.map(([r]) => r.after)).toEqual([null, cursor]);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
  await h.set(0, 1, 2);
  expect((await h.list())[0].cadence).toEqual({ revision: 2, intervalHours: 0 });
  await h.drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(2);
});

test("late responses from the first automatic read cannot commit after the owner stops", async () => {
  const h = await setup();
  h.read.mockImplementationOnce(async () => { await h.set(0, 1, 0); return page(cursor); });
  await h.set(1, 0, 0);
  await h.drain();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(await h.row()).toMatchObject({ revision: 1 });
  expect((await h.row())?.lastSuccessAt).toBeUndefined();
  expect((await h.row())?.cursor).toBeUndefined();
  await h.drain(hour);
  expect(h.read).toHaveBeenCalledTimes(1);
});

test.each(["manual first", "manual joins", "automatic only"])("stopping a pending automatic read respects manual work (%s)", async order => {
  const h = await setup();
  if (order === "manual first") await h.refresh();
  await h.set(6, 0, 0);
  if (order === "manual joins") await h.refresh();
  await h.set(0, 1, 0);
  await h.drain(7 * hour);
  expect(h.read).toHaveBeenCalledTimes(order === "automatic only" ? 0 : 1);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(0);
});

test("old and concurrent late wakes coalesce after interval changes without catching up", async () => {
  const h = await setup();
  await h.set(1, 0, 0);
  await h.drain();
  const checkpointId = (await h.row())!._id;
  const wake = (revision: number, dueAt: number) => h.t.mutation(anyApi.connections.wakeLinearCadence,
    { checkpointId, cadenceRevision: revision, dueAt });
  const old = (await h.list())[0].cadence;
  await h.set(6, 1, 1);
  const current = (await h.list())[0].cadence;
  vi.setSystemTime(new Date(current.nextAt + 4 * hour));
  await wake(old.revision, old.nextAt);
  await Promise.all([wake(current.revision, current.nextAt), wake(current.revision, current.nextAt)]);
  await h.drain();
  expect(h.read).toHaveBeenCalledTimes(2);
  const next = (await h.list())[0].cadence.nextAt;
  expect(next).toBeGreaterThanOrEqual(current.nextAt + 10 * hour);
});

test.each(["advance", "stop"])("the currently due wake finishes without canceling itself (%s)", async effect => {
  const h = await setup();
  await h.set(1, 0, 0);
  await h.drain();
  const row = (await h.row())!, wake = row.linearCadence!;
  if (effect === "stop") await h.t.run(({ db }) => db.patch(h.preferencesId, { importFilters: [{ provider: "linear", scopeIds: [] }] }));
  vi.setSystemTime(new Date(wake.nextAt!));
  const args = { checkpointId: row._id, cadenceRevision: wake.revision, dueAt: wake.nextAt };
  // A real scheduled mutation still sees itself as pending. Running the handler
  // directly reproduces that state and makes any attempt to cancel it observable.
  await h.t.mutation(anyApi.connections.wakeLinearCadence, args);
  expect((await h.jobs()).find(j => j._id === wake.wakeJobId)?.state.kind).toBe("pending");
  await h.t.mutation(anyApi.connections.wakeLinearCadence, args);
  await h.drain();
  expect(h.read).toHaveBeenCalledTimes(effect === "advance" ? 2 : 1);
});

test("provider retry delays move the one wake and budget exhaustion stops the team", async () => {
  const h = await setup();
  h.read.mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 2 * hour })
    .mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 25 * hour });
  await h.set(1, 0, 0);
  await h.drain();
  const delayed = (await h.list())[0];
  expect(delayed.cadence.nextAt).toBe(delayed.retryAt);
  await h.drain(hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  await h.drain(delayed.retryAt - Date.now() + 5);
  expect((await h.list())[0]).toMatchObject({ refreshState: "exhausted", cadence: { revision: 2, intervalHours: 0 } });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(0);
  await expect(h.set(1, 2, 2)).rejects.toThrow();
});

test.each(["pause", "disconnect", "filter", "credential", "owner", "selected team"])("authority changes stop future automatic reads (%s)", async change => {
  const h = await setup();
  await h.set(1, 0, 0);
  await h.drain();
  if (change === "pause" || change === "disconnect") {
    await h.client.mutation(anyApi.connections[change], { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID() });
    if (change === "pause") await h.client.mutation(anyApi.connections.resume, { ...h.target, expectedRevision: 3, operationId: crypto.randomUUID() });
  } else if (change === "filter") {
    await h.t.run(({ db }) => db.patch(h.preferencesId, { importFilters: [{ provider: "linear", scopeIds: ["b"] }] }));
  } else if (change === "credential") {
    await h.t.run(({ db }) => db.patch(h.connection._id, { secretRef: undefined }));
  } else if (change === "selected team") {
    await h.t.run(({ db }) => db.patch(h.connection._id, { scopeIds: ["b"] }));
  } else {
    await h.t.run(async ({ db }) => db.patch(h.connection.workspaceId, { ownerId: await db.insert("users", {}) }));
  }
  await h.drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.row())?.linearCadence?.intervalHours).toBe(0);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(0);
});

test("failed automatic jobs stop recurrence and manual recovery keeps it off", async () => {
  const h = await setup();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "");
  await h.set(1, 0, 0);
  await h.drain();
  expect((await h.list())[0].cadence).toMatchObject({ intervalHours: 0, stopReason: "read_failed" });
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", storageKey);
  await h.refresh();
  await h.drain(hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.list())[0].cadence).toMatchObject({ intervalHours: 0, stopReason: "read_failed" });
});

test("explicit team re-enrollment after a failed automatic read waits for pressure to clear", async () => {
  const h = await setup();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "");
  await h.set(1, 0, 0);
  await h.drain();
  expect((await h.list())[0].cadence.stopReason).toBe("read_failed");
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.set(6, 1, 0);
  expect((await h.list())[0].cadence).toMatchObject({ intervalHours: 6, usageDeferred: true });
  expect(h.read).not.toHaveBeenCalled();
});

test.each(["filter update", "credential rotation"])("%s cancels outstanding automatic jobs in the same transaction", async change => {
  const h = await setup();
  await h.set(24, 0, 0);
  if (change === "filter update") {
    await h.client.mutation(anyApi.connectionFilters.update, { ...h.target, selectedTeamIds: ["b"], excludedIssueIds: [],
      expectedRevision: 2, operationId: crypto.randomUUID() });
  } else {
    const envelope = await sealProviderTokens(h.connection, 2, { accessToken: "rotated-synthetic-access" });
    await h.t.mutation(internal.integrationSecrets.store, { workspaceId: h.connection.workspaceId, connectionId: h.connection._id,
      accountId: h.connection.accountId, provider: "linear", expectedConnectionRevision: 2, expectedSecretRevision: 1, grantedScopes: ["read"], ...envelope });
  }
  expect((await h.jobs()).map(j => j.state.kind)).toEqual(["canceled", "canceled"]);
  expect((await h.row())?.linearCadence?.intervalHours).toBe(0);
  await h.drain(24 * hour);
  expect(h.read).not.toHaveBeenCalled();
});
