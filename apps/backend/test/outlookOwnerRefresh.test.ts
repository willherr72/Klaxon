import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { outlookMayBeStale } from "../convex/model/calendarStore";
import { defineOutlookDeltaPoll, type ReadOutlookDelta } from "../convex/model/outlookDeltaPoll";
import { defineOutlookRecoveryPoll } from "../convex/model/outlookRecoveryPoll";
import { sealProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{subject: string} | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

const base = "https://graph.microsoft.com/v1.0/me/calendars/team/calendarView/delta";
const terminal = base + "?$deltatoken=round";
const week = { startAt: Date.parse("2028-03-10T06:00Z"), endAt: Date.parse("2028-03-17T05:00Z") };
const ready = { checkpointRevision: 0, refreshState: "ready", retryAt: null, recovery: false };

async function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2028-03-11T02:30Z"));
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValue({
    kind: "page", graphPage: { value: [], "@odata.deltaLink": terminal },
  });
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/calendar.ts": () => import("../convex/calendar"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/outlookSync.ts": () => import("../convex/outlookSync"),
    "../convex/outlookPoll.ts": async () => ({ poll: defineOutlookDeltaPoll(read), recover: defineOutlookRecoveryPoll(read) }),
  } });
  const conn = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    await db.insert("preferences", { workspaceId, userId, ...recordVersion, publicId: "preferences",
      timezone: "America/Chicago", workHours: [], breaks: [], bufferMinutes: 0,
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true, discretionaryMinutes: 0 },
      notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [] });
    const id = await db.insert("integrationConnections", { ...recordVersion, publicId: "source", workspaceId, userId,
      provider: "outlook", accountId: "private-account", scopeIds: ["team", "second"], requestedScopes: ["Calendars.ReadBasic"],
      metadataPolicy: "busy_only", state: "reauthorization_required" });
    return (await db.get(id))!;
  });
  const address = { workspaceId: conn.workspaceId, connectionId: conn._id };
  const envelope = await sealProviderTokens(conn, 1, { accessToken: "synthetic-token" });
  await t.mutation(internal.integrationSecrets.store, { ...address, ...envelope, accountId: conn.accountId, provider: "outlook",
    grantedScopes: ["Calendars.ReadBasic"], expectedConnectionRevision: 1, expectedSecretRevision: 0 });
  const client = t.withIdentity({ subject: conn.userId });
  const target = { workspaceId: conn.workspaceId, publicId: conn.publicId };
  const list = () => client.query(anyApi.connections.outlookCalendars, target);
  const refresh = (revision = 0, changes = {}) => client.mutation(anyApi.connections.refreshOutlook, { ...target,
    calendarId: "team", expectedRevision: 2, expectedCheckpointRevision: revision, operationId: crypto.randomUUID(), ...changes });
  const jobs = () => t.run(({ db }) => db.system.query("_scheduled_functions").collect());
  const finish = () => t.finishAllScheduledFunctions(() => vi.runAllTimers());
  const row = () => t.run(({ db }) => db.query("syncCheckpoints").unique());
  const stale = () => t.run(({ db }) => outlookMayBeStale(db, conn.workspaceId, conn.userId, week));
  return { t, conn, client, target, address, read, list, refresh, jobs, finish, row, stale };
}

test("two owner refreshes coalesce at one position, survive replay and use the owner's DST week", async () => {
  const h = await setup();
  expect(await h.list()).toEqual(["team", "second"].map(calendarId => ({ calendarId, ...ready })));
  const operationId = crypto.randomUUID();
  const receipt = await h.refresh(0, { operationId });
  expect(receipt.revision).toBe(2);
  await h.refresh();
  expect(await h.jobs()).toHaveLength(1);
  expect((await h.list())[0].refreshState).toBe("queued");
  expect((await h.list())[1]).toEqual({ calendarId: "second", ...ready });
  expect((await h.row())?.outlookWindow).toEqual(week);
  expect(await h.stale()).toBe(true);
  await h.finish();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(h.read.mock.calls[0][0].url).toBe(base + "()?startDateTime=2028-03-10T06%3A00%3A00.000Z&endDateTime=2028-03-17T05%3A00%3A00.000Z");
  expect((await h.list())[0]).toMatchObject({ checkpointRevision: 1, refreshState: "ready" });
  expect(await h.refresh(0, { operationId })).toEqual(receipt);
  await expect(h.refresh(0)).rejects.toThrow();
  await expect(h.refresh(1, { operationId })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  expect(await h.jobs()).toHaveLength(1);
  await h.refresh(1);
  expect(await h.stale()).toBe(false);
  await h.finish();
  expect(h.read.mock.calls[1][0].url).toBe(terminal);
});

test("unselected, unauthorized and invalidated owner requests cannot fetch", async () => {
  const h = await setup();
  await expect(h.t.query(anyApi.connections.outlookCalendars, h.target)).rejects.toThrow();
  const other = await h.t.run(({ db }) => db.insert("users", {}));
  await expect(h.t.withIdentity({ subject: other }).query(anyApi.connections.outlookCalendars, h.target)).rejects.toThrow();
  await expect(h.refresh(0, { calendarId: "other" })).rejects.toThrow();
  await expect(h.refresh(0, { expectedRevision: 1 })).rejects.toThrow();
  expect(await h.jobs()).toHaveLength(0);
  await h.refresh();
  await h.client.mutation(anyApi.connections.pause, { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID() });
  expect((await h.list())[0].refreshState).toBe("unavailable");
  await expect(h.refresh(0, { expectedRevision: 3 })).rejects.toThrow();
  await h.finish();
  expect(h.read).not.toHaveBeenCalled();
  await h.t.run(({ db }) => db.patch(h.conn._id, { grantedScopes: ["Calendars.ReadWrite"] }));
  expect(await h.list()).toEqual([]);
});

test("refresh dispatch selects recovery and honors its provider retry budget", async () => {
  const h = await setup();
  const row = await h.t.run(({ db }) => db.insert("syncCheckpoints", { ...recordVersion, ...h.address,
    publicId: "checkpoint", stream: "calendar_events:team", cursor: terminal, outlookWindow: week, outlookRecoveryOwnerId: h.conn.userId }));
  h.read.mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 120_000 });
  expect((await h.list())[0]).toMatchObject({ checkpointRevision: 1, refreshState: "ready", recovery: true });
  await h.refresh(1);
  await h.finish();
  expect(h.read.mock.calls[0][0].url).toContain("startDateTime=");
  expect((await h.row())?.cursor).toBe(terminal);
  expect((await h.list())[0]).toMatchObject({ checkpointRevision: 2, refreshState: "deferred", recovery: true });
  await expect(h.refresh(2)).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(row, { consecutiveFailures: 5 }));
  expect((await h.list())[0].refreshState).toBe("exhausted");
  await expect(h.refresh(2)).rejects.toThrow();
  expect(await h.jobs()).toHaveLength(1);
});

test("a legacy primary alias or missing recovery window cannot select an unproven calendar", async () => {
  const h = await setup();
  const id = await h.t.run(({ db }) => db.insert("syncCheckpoints", { ...recordVersion, ...h.address,
    publicId: "checkpoint", stream: "calendar_events:team", cursor: terminal.replace("/calendars/team", "") }));
  expect((await h.list())[0].refreshState).toBe("unavailable");
  await expect(h.refresh(1)).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(id, { cursor: terminal, outlookRecoveryOwnerId: h.conn.userId }));
  expect((await h.list())[0].refreshState).toBe("unavailable");
  await expect(h.refresh(1)).rejects.toThrow();
  expect(await h.jobs()).toHaveLength(0);
});

test("an unfinished scan exposes its continuation state without returning the cursor", async () => {
  const h = await setup();
  const next = base + "()?%24skipToken=private-position%2B3";
  h.read.mockResolvedValueOnce({ kind: "page", graphPage: { value: [], "@odata.nextLink": next } });
  const first = await Promise.all([h.refresh(), h.refresh()]);
  expect(first[0].revision).toBe(first[1].revision);
  expect(await h.jobs()).toHaveLength(1);
  await h.finish();
  const checkpointPublicId = (await h.row())!.publicId;
  expect((await h.list())[0]).toEqual({ calendarId: "team", ...ready, checkpointRevision: 1, checkpointPublicId, hasMore: true, savedWindow: week });
  await h.refresh(1);
  await h.finish();
  expect(h.read.mock.calls[1][0].url).toBe(next);
  expect((await h.list())[0]).toEqual({ calendarId: "team", ...ready, checkpointRevision: 2, checkpointPublicId, savedWindow: week,
    advanceAvailableAt: tomorrow });
});

test("an action failure before a checkpoint update releases the queued state for explicit retry", async () => {
  const h = await setup();
  const key = process.env.KLAXON_PROVIDER_STORAGE_KEY!;
  await h.refresh();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", undefined);
  await h.finish();
  expect(h.read).not.toHaveBeenCalled();
  const checkpointPublicId = (await h.row())!.publicId;
  expect(await h.stale()).toBe(true);
  expect((await h.list())[0]).toEqual({ calendarId: "team", ...ready, checkpointPublicId, lastRefreshFailed: true, savedWindow: week });
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", key);
  await h.refresh();
  await h.finish();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.list())[0]).toEqual({ calendarId: "team", ...ready, checkpointRevision: 1, checkpointPublicId, savedWindow: week,
    advanceAvailableAt: tomorrow });
  expect(await h.stale()).toBe(false);
});

test("transferring ownership before dispatch prevents provider access and receipt replay by either account", async () => {
  const h = await setup();
  const operationId = crypto.randomUUID();
  await h.refresh(0, { operationId });
  const successor = await h.t.run(async ({ db }) => {
    const previous = (await db.query("memberships").unique())!;
    const userId = await db.insert("users", {});
    await db.patch(previous._id, { role: "reader" });
    await db.patch(h.conn.workspaceId, { ownerId: userId });
    await db.insert("memberships", { workspaceId: h.conn.workspaceId, userId, publicId: "successor", role: "owner", ...recordVersion });
    return userId;
  });
  await expect(h.refresh(0, { operationId })).rejects.toThrow();
  const current = h.t.withIdentity({ subject: successor });
  await expect(current.query(anyApi.connections.outlookCalendars, h.target)).rejects.toThrow();
  await expect(current.mutation(anyApi.connections.refreshOutlook, { ...h.target, expectedRevision: 2,
    expectedCheckpointRevision: 0, calendarId: "team", operationId })).rejects.toThrow();
  await h.finish();
  expect(h.read).not.toHaveBeenCalled();
});

const upcomingWeek = { startAt: Date.parse("2028-03-18T05:00Z"), endAt: Date.parse("2028-03-25T05:00Z") };
const tomorrow = Date.parse("2028-03-11T06:00Z");
const secondTerminal = base + "?$deltatoken=new";
const firstPage = base + "?$skiptoken=one";
const graphPage = (value: unknown[], link: string, more = false) => ({
  kind: "page" as const, graphPage: { value, [more ? "@odata.nextLink" : "@odata.deltaLink"]: link },
});
const meeting = (id: string, day: string) => ({ id, lastModifiedDateTime: day + "T01:00:00Z", type: "singleInstance",
  isCancelled: false, isAllDay: false, start: { dateTime: day + "T09:00:00", timeZone: "UTC" },
  end: { dateTime: day + "T10:00:00", timeZone: "UTC" }, showAs: "busy", subject: "private" });

test("pausing a confirmed Outlook calendar keeps availability uncertain until each resumed calendar finishes", async () => {
  const h = await setup();
  const secondCursor = terminal.replace("/team/", "/second/");
  async function refreshPage(calendarId: string, revision: number, checkpoint: number, page: ReturnType<typeof graphPage>) {
    h.read.mockResolvedValueOnce(page);
    await h.refresh(checkpoint, { calendarId, expectedRevision: revision });
    await h.finish();
  }
  const placement = (day: string) => h.client.query(anyApi.calendar.checkPlacement, { workspaceId: h.conn.workspaceId,
    startAt: Date.parse(day + "T09:00Z"), endAt: Date.parse(day + "T10:00Z") });
  await refreshPage("team", 2, 0, graphPage([meeting("cached", "2028-03-12")], terminal));
  await refreshPage("second", 2, 0, graphPage([], secondCursor));
  const busy = await placement("2028-03-12");
  expect(busy).toEqual({ conflicts: [{ kind: "event", publicId: expect.any(String),
    startAt: Date.parse("2028-03-12T09:00Z"), endAt: Date.parse("2028-03-12T10:00Z") }] });
  const empty = () => placement("2028-03-13");
  const uncertain = { conflicts: [], outlookMayBeStale: true };
  expect(await empty()).toEqual({ conflicts: [] });

  const paused = await h.client.mutation(anyApi.connections.pause, { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID() });
  expect(await empty()).toEqual(uncertain);
  expect(await placement("2028-03-12")).toEqual({ ...busy, outlookMayBeStale: true });
  const resumed = await h.client.mutation(anyApi.connections.resume, { ...h.target,
    expectedRevision: paused.revision, operationId: crypto.randomUUID() });
  expect(await empty()).toEqual(uncertain);

  await refreshPage("second", resumed.revision, 1, graphPage([], secondCursor));
  expect(h.read.mock.lastCall?.[0].url).toBe(secondCursor);
  expect(await empty()).toEqual(uncertain);
  await refreshPage("team", resumed.revision, 1, graphPage([], firstPage, true));
  expect(h.read.mock.lastCall?.[0].url).toBe(terminal);
  expect(await empty()).toEqual(uncertain);
  await refreshPage("team", resumed.revision, 2, graphPage([], secondTerminal));
  expect(h.read.mock.lastCall?.[0].url).toBe(firstPage);
  expect(await empty()).toEqual({ conflicts: [] });
  expect(await placement("2028-03-12")).toEqual(busy);
});

test.each([429, 503])("saved-week availability stays uncertain after HTTP %i until a terminal delta", async status => {
  const h = await setup();
  if (status === 503) h.read.mockResolvedValueOnce(graphPage([meeting("cached", "2028-03-12")], terminal));
  await h.refresh();
  await h.finish();
  const confirmed = (await h.row())!;
  const events = () => h.t.run(({ db }) => db.query("calendarEvents").collect());
  const cached = await events();
  expect(await h.stale()).toBe(false);
  h.read.mockResolvedValueOnce({ kind: "error", status });
  await h.refresh(1);
  await h.finish();
  const failed = (await h.row())!;
  expect(failed).toMatchObject({ cursor: terminal, lastSuccessAt: confirmed.lastSuccessAt });
  expect(await events()).toEqual(cached);
  expect(await h.stale()).toBe(true);
  vi.setSystemTime(failed.retryAt! + 1);
  h.read.mockResolvedValueOnce(graphPage([], firstPage, true));
  await h.refresh(2);
  expect(await h.stale()).toBe(true);
  await h.finish();
  expect(await h.stale()).toBe(true);
  await h.refresh(3);
  await h.finish();
  expect(await h.stale()).toBe(false);
  expect(await events()).toEqual(cached);
});

test("resetting the budget and keeping a failed replacement week cannot confirm the saved read", async () => {
  const h = await setup();
  await h.refresh();
  await h.finish();
  h.read.mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 25 * 60 * 60_000 });
  await h.refresh(1);
  await h.finish();
  const failed = (await h.row())!;
  // A pre-upgrade rate-limit diagnostic lacks the affected-week field.
  await h.t.run(({ db }) => db.patch(failed._id, { outlookSavedReadFailed: undefined }));
  expect(await h.stale()).toBe(true);
  vi.setSystemTime(failed.retryAt! + 1);
  await h.client.mutation(anyApi.connections.retry, { ...h.target, operationId: crypto.randomUUID(), expectedRevision: 2,
    checkpointPublicId: failed.publicId, expectedCheckpointRevision: 2 });
  expect(await h.stale()).toBe(true);
  h.read.mockResolvedValueOnce({ kind: "error", status: 503 });
  await h.refresh(3, { advanceWindow: true, expectedRevision: 3 });
  await h.finish();
  await h.client.mutation(anyApi.connections.cancelOutlookWindow, { ...h.target, operationId: crypto.randomUUID(),
    calendarId: "team", expectedRevision: 3, expectedCheckpointRevision: 4 });
  expect(await h.stale()).toBe(true);
  vi.setSystemTime((await h.row())!.retryAt! + 1);
  await h.refresh(5, { expectedRevision: 3 });
  await h.finish();
  expect(await h.stale()).toBe(false);
});

test("the owner can move a completed calendar to a fresh local week, atomically across pages", async () => {
  const h = await setup();
  const events = () => h.t.run(({ db }) => db.query("calendarEvents").collect());
  await expect(h.refresh(0, { advanceWindow: true })).rejects.toThrow();
  h.read.mockResolvedValueOnce(graphPage([meeting("historical-meeting", "2028-03-12")], terminal));
  await h.refresh();
  await h.finish();
  const historical = await events();
  const oldCheckpoint = (await h.row())!;
  expect((await h.list())[0]).toMatchObject({ advanceAvailableAt: tomorrow });
  await expect(h.refresh(1, { advanceWindow: true })).rejects.toThrow();
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  expect((await h.list())[0]).toMatchObject({ canAdvanceWindow: true, savedWindow: week });
  const operationId = crypto.randomUUID();
  const [receipt] = await Promise.all([h.refresh(1, { advanceWindow: true, operationId }), h.refresh(1, { advanceWindow: true })]);
  await expect(h.refresh(1, { operationId })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await h.refresh(1);
  expect(await h.jobs()).toHaveLength(2);
  expect((await h.list())[0]).toMatchObject({ nextWindow: upcomingWeek, savedWindow: week, refreshState: "queued" });
  expect(await h.row()).toMatchObject({ cursor: terminal, revision: 1, outlookWindow: week,
    outlookNextWindow: upcomingWeek, outlookPartialOwnerId: h.conn.userId, lastSuccessAt: oldCheckpoint.lastSuccessAt });
  const scope = { ...h.address, calendarId: "team", accountId: h.conn.accountId, expectedConnectionRevision: 2, expectedCheckpointRevision: 1 };
  const stalePoll = await h.t.action(internal.outlookPoll.poll, { ...scope, viewWindow: week });
  expect(stalePoll.state).toBe("resync_required");
  await expect(h.t.mutation(internal.outlookSync.applyGraphPage, { ...scope, viewWindow: week,
    requestCursor: terminal, graphPage: graphPage([], secondTerminal).graphPage })).rejects.toThrow();
  await expect(h.t.mutation(internal.integrationSync.record, { ...h.address, stream: "calendar_events", scopeId: "team",
    expectedConnectionRevision: 2, expectedCheckpointRevision: 1, outlookWindow: week, outcome: { kind: "transient" } })).rejects.toThrow();
  await expect(h.t.mutation(internal.integrationSync.expireOutlookCursor, { ...h.address, stream: "calendar_events",
    scopeId: "team", accountId: h.conn.accountId, expectedConnectionRevision: 2, expectedCheckpointRevision: 1,
    outlookWindow: week, requestCursor: terminal })).rejects.toThrow();
  h.read.mockResolvedValueOnce(graphPage([meeting("new-first", "2028-03-19")], firstPage, true))
    .mockImplementationOnce(async () => {
      expect(await events()).toEqual(historical);
      expect(await h.row()).toMatchObject({ cursor: terminal, revision: 1, outlookWindow: week, outlookNextWindow: upcomingWeek });
      return graphPage([meeting("new-final", "2028-03-20")], secondTerminal);
    });
  await h.finish();
  expect(h.read.mock.calls.map(([r]) => r.url)).toEqual([
    base + "()?startDateTime=2028-03-10T06%3A00%3A00.000Z&endDateTime=2028-03-17T05%3A00%3A00.000Z",
    base + "()?startDateTime=2028-03-18T05%3A00%3A00.000Z&endDateTime=2028-03-25T05%3A00%3A00.000Z", firstPage]);
  expect(await h.row()).toMatchObject({ revision: 2, cursor: secondTerminal, outlookWindow: upcomingWeek });
  expect((await h.row())?.outlookNextWindow).toBeUndefined();
  expect((await h.row())?.outlookPartialOwnerId).toBeUndefined();
  const all = await events();
  expect(all).toContainEqual(historical[0]);
  expect(all.map(e => e.externalEventId).sort()).toEqual(["historical-meeting", "new-final", "new-first"]);
  expect(await h.refresh(1, { advanceWindow: true, operationId })).toEqual(receipt);
  await expect(h.refresh(1, { advanceWindow: true })).rejects.toThrow();
  h.read.mockResolvedValueOnce(graphPage([], secondTerminal));
  await h.refresh(2);
  await h.finish();
  expect(h.read.mock.calls.at(-1)![0].url).toBe(secondTerminal);
});

test("a pending week survives rate limiting and retries the same dates after midnight", async () => {
  const h = await setup();
  await h.refresh();
  await h.finish();
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  await h.refresh(1, { advanceWindow: true });
  h.read.mockResolvedValueOnce(graphPage([meeting("discarded", "2028-03-20")], firstPage, true))
    .mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 120_000 });
  await h.finish();
  expect((await h.list())[0]).toMatchObject({ refreshState: "deferred", checkpointRevision: 2, nextWindow: upcomingWeek, savedWindow: week });
  expect(await h.t.run(({ db }) => db.query("calendarEvents").collect())).toEqual([]);
  await expect(h.refresh(2, { advanceWindow: true })).rejects.toThrow();
  vi.setSystemTime(new Date("2028-03-19T08:00Z"));
  await expect(h.refresh(2, { advanceWindow: true })).rejects.toThrow();
  h.read.mockResolvedValueOnce(graphPage([], secondTerminal));
  await h.refresh(2);
  await h.finish();
  expect(h.read.mock.calls.at(-1)![0].url).toBe(h.read.mock.calls[1][0].url);
  expect(await h.row()).toMatchObject({ cursor: secondTerminal, outlookWindow: upcomingWeek, revision: 3 });
});

test("partial, recovering and already queued regular reads cannot start another week", async () => {
  const h = await setup();
  h.read.mockResolvedValueOnce(graphPage([], firstPage, true));
  await h.refresh();
  await h.finish();
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  await expect(h.refresh(1, { advanceWindow: true })).rejects.toThrow();
  await h.refresh(1);
  await h.finish();
  await h.refresh(2);
  await expect(h.refresh(2, { advanceWindow: true })).rejects.toThrow();
  await h.finish();
  const row = (await h.row())!;
  await h.t.run(({ db }) => db.patch(row._id, { outlookRecoveryOwnerId: h.conn.userId }));
  await expect(h.refresh(row.revision, { advanceWindow: true })).rejects.toThrow();
  expect((await h.row())?.outlookNextWindow).toBeUndefined();
});

test.each(["older move", "equal-version move", "connection paused"] as const)("a %s rolls back the upcoming snapshot", async failure => {
  const h = await setup();
  h.read.mockResolvedValueOnce(graphPage([meeting("keep", "2028-03-12")], terminal));
  await h.refresh();
  await h.finish();
  const rows = () => h.t.run(({ db }) => db.query("calendarEvents").collect());
  const before = await rows();
  const successAt = (await h.row())!.lastSuccessAt;
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  await h.refresh(1, { advanceWindow: true });
  h.read.mockResolvedValueOnce(graphPage([meeting("tentative", "2028-03-21")], firstPage, true))
    .mockImplementationOnce(async () => {
      if (failure === "connection paused") {
        await h.client.mutation(anyApi.connections.pause, { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID() });
      }
      return graphPage([{ ...meeting("keep", "2028-03-22"),
        lastModifiedDateTime: failure === "older move" ? "2028-03-12T00:59:59.9999999Z" : "2028-03-12T01:00:00Z" }], secondTerminal);
    });
  await h.finish();
  expect(await rows()).toEqual(before);
  expect(await h.row()).toMatchObject({ cursor: terminal, outlookWindow: week, outlookNextWindow: upcomingWeek,
    outlookPartialOwnerId: h.conn.userId, lastSuccessAt: successAt, revision: failure === "connection paused" ? 1 : 2 });
  expect(h.read).toHaveBeenCalledTimes(3);
});

test("a newer confirmed Outlook move brings the same meeting into the upcoming week", async () => {
  const h = await setup();
  const old = meeting("moved-meeting", "2028-03-12");
  const newTime = { ...meeting(old.id, "2028-03-22"), lastModifiedDateTime: "2028-03-12T01:00:00.0000001Z" };
  h.read.mockResolvedValueOnce(graphPage([old, meeting("historical-meeting", "2028-03-13")], terminal));
  await h.refresh();
  await h.finish();
  const events = () => h.t.run(({ db }) => db.query("calendarEvents").collect());
  const before = await events();
  const original = before.find(row => row.externalEventId === old.id)!;
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  h.read.mockResolvedValueOnce(graphPage([newTime], firstPage, true)).mockImplementationOnce(async () => {
    expect(await events()).toEqual(before);
    return graphPage([], secondTerminal);
  });
  await h.refresh(1, { advanceWindow: true });
  await h.finish();
  expect(await h.row()).toMatchObject({ cursor: secondTerminal, outlookWindow: upcomingWeek });
  const after = await events();
  expect(after).toHaveLength(2);
  expect(after.find(row => row.externalEventId === old.id)).toMatchObject({ _id: original._id, publicId: original.publicId,
    revision: original.revision + 1, startAt: Date.parse("2028-03-22T09:00Z"), endAt: Date.parse("2028-03-22T10:00Z") });
  expect(after.find(row => row.externalEventId === "historical-meeting")).toEqual(before.find(row => row.externalEventId === "historical-meeting"));
});

async function queuedWeekChange() {
  const h = await setup();
  const calendarId = "team";
  h.read.mockResolvedValueOnce(graphPage([meeting("old-meeting", "2028-03-13")], terminal));
  await h.refresh();
  await h.finish();
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  await h.refresh(1, { advanceWindow: true });
  const cancel = (revision: number, args = {}) => h.client.mutation(anyApi.connections.cancelOutlookWindow,
    { ...h.target, calendarId, expectedRevision: 2, expectedCheckpointRevision: revision, operationId: crypto.randomUUID(), ...args });
  const events = () => h.t.run(({ db }) => db.query("calendarEvents").collect());
  return { ...h, cancel, events };
}

test("cancelling a queued change restores its completed window and replays the owner receipt exactly", async () => {
  const h = await queuedWeekChange();
  const before = (await h.row())!;
  const events = await h.events();
  const operationId = crypto.randomUUID();
  await expect(h.cancel(0, { operationId })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(h.cancel(1, { expectedRevision: 1 })).rejects.toThrow(/REVISION_CONFLICT/);
  const receipt = await h.cancel(1, { operationId });
  expect(await h.cancel(1, { operationId })).toEqual(receipt);
  await expect(h.refresh(1, { advanceWindow: true, operationId })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await expect(h.cancel(1)).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(h.cancel(2)).rejects.toThrow(/OUTLOOK_WINDOW_CHANGE_UNAVAILABLE/);
  expect((await h.jobs()).at(-1)!.state.kind).toBe("canceled");
  await h.finish();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(await h.events()).toEqual(events);
  const after = (await h.row())!;
  expect(after).toMatchObject({ revision: 2, cursor: terminal, outlookWindow: week, lastSuccessAt: before.lastSuccessAt,
    outlookCoverageOwnerId: before.outlookCoverageOwnerId });
  expect(after.outlookNextWindow).toBeUndefined();
  expect(after.outlookPartialOwnerId).toBeUndefined();
  expect(after.outlookRefreshJob).toBeUndefined();
  await h.refresh(2);
  await h.finish();
  expect(h.read.mock.calls.at(-1)![0].url).toBe(terminal);
  await h.t.run(({ db }) => db.patch(h.conn._id, { grantedScopes: [] }));
  await expect(h.cancel(1, { operationId })).rejects.toThrow();
});

test("a cancelled in-flight response cannot apply after a new change to the exact same target", async () => {
  const h = await queuedWeekChange();
  const events = await h.events();
  h.read.mockImplementationOnce(async () => {
    await h.cancel(1);
    await h.refresh(2, { advanceWindow: true });
    return graphPage([meeting("stale", "2028-03-20")], secondTerminal);
  }).mockResolvedValueOnce(graphPage([], secondTerminal + "accepted"));
  await h.finish();
  expect(await h.events()).toEqual(events);
  expect(await h.row()).toMatchObject({ revision: 3, outlookWindow: upcomingWeek, cursor: secondTerminal + "accepted" });
  expect(h.read).toHaveBeenCalledTimes(3);
});

test.each([120_000, 2 * 24 * 60 * 60_000])("cancelling a blocked week preserves the provider delay %i", async delay => {
  const h = await queuedWeekChange();
  h.read.mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: delay });
  await h.finish();
  const before = (await h.row())!;
  const status = (await h.list())[0].refreshState;
  await h.cancel(2);
  const after = (await h.row())!;
  expect(after).toMatchObject({ revision: 3, cursor: before.cursor, outlookWindow: before.outlookWindow,
    lastSuccessAt: before.lastSuccessAt, lastError: before.lastError, lastErrorAt: before.lastErrorAt,
    retryAt: before.retryAt, consecutiveFailures: before.consecutiveFailures });
  expect(await h.stale()).toBe(false);
  expect((await h.list())[0]).toMatchObject({ refreshState: status, retryAt: before.retryAt });
  expect((await h.list())[0].advanceAvailableAt).toBe(status === "deferred" ? before.retryAt : undefined);
  await expect(h.refresh(3)).rejects.toThrow();
  await expect(h.refresh(3, { advanceWindow: true })).rejects.toThrow();
});

test("withdrawn calendar consent forbids cancellation of a pending target", async () => {
  const h = await queuedWeekChange();
  await h.t.run(({ db }) => db.patch(h.conn._id, { scopeIds: ["second"] }));
  await expect(h.cancel(1)).rejects.toThrow();
  expect(await h.row()).toMatchObject({ revision: 1, outlookNextWindow: upcomingWeek, cursor: terminal });
  await h.finish();
  expect(h.read).toHaveBeenCalledTimes(1);
});

const hour = 3_600_000;
function cadenceHarness(h: Awaited<ReturnType<typeof setup>>) {
  const set = (intervalHours: number, expectedCadenceRevision: number, expectedCheckpointRevision: number, extra = {}) =>
    h.client.mutation(anyApi.connections.setOutlookCadence, { ...h.target, calendarId: "team", expectedRevision: 2,
      expectedCheckpointRevision, expectedCadenceRevision, intervalHours, operationId: crypto.randomUUID(), ...extra });
  const status = async () => (await h.list())[0];
  const drain = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    await h.t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(5);
    await h.t.finishInProgressScheduledFunctions();
  };
  return { set, status, drain };
}

test("an owner opts one selected calendar into a bounded recurrence and turns it off", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  expect((await status()).cadence).toBeUndefined();
  const now = Date.now(), operationId = crypto.randomUUID();
  const receipt = await set(1, 0, 0, { operationId });
  expect(await set(1, 0, 0, { operationId })).toEqual(receipt);
  await expect(set(6, 0, 0)).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(set(6, 0, 0, { operationId })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  const first = (await status()).cadence;
  expect(first).toMatchObject({ revision: 1, intervalHours: 1 });
  expect(first.nextAt).toBeGreaterThanOrEqual(now + hour);
  expect(first.nextAt).toBeLessThan(now + hour + 10);
  expect((await h.list())[1].cadence).toBeUndefined();
  await drain();
  expect(h.read).toHaveBeenCalledTimes(1);
  await drain(first.nextAt - Date.now() - 15);
  expect(h.read).toHaveBeenCalledTimes(1);
  await drain(15);
  expect(h.read).toHaveBeenCalledTimes(2);
  await drain(hour);
  expect(h.read).toHaveBeenCalledTimes(3);
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(1);
  await set(0, 1, 3);
  expect((await status()).cadence).toEqual({ revision: 2, intervalHours: 0 });
  await drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(3);
});

test("owner enrollment repairs a missing deferred Outlook wake at the saved deadline", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  h.read.mockResolvedValueOnce(graphPage([], firstPage, true));
  await h.refresh();
  await h.finish();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await set(6, 0, 1);
  const row = (await h.row())!, saved = row.outlookCadence!;
  const deadline = saved.nextAt!;
  let wakeJobId = saved.wakeJobId!;
  await h.t.run(({ scheduler }) => scheduler.cancel(wakeJobId));
  await expect(h.t.run(async ({ scheduler }) => {
    wakeJobId = await scheduler.runAt(deadline, internal.connections.wakeOutlookCadence,
      { checkpointId: row._id, cadenceRevision: 1, dueAt: deadline });
    throw new Error("Omit scheduler row");
  })).rejects.toThrow("Omit scheduler row");
  await h.t.run(({ db }) => db.patch(row._id, { outlookCadence: { ...saved, wakeJobId } }));
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
  expect((await status()).cadence).toEqual({ intervalHours: 0, revision: 1 });
  await set(6, 1, 1);
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toEqual([
    expect.objectContaining({ name: expect.stringContaining("wakeOutlookCadence"), scheduledTime: deadline }),
  ]);
  expect(await h.row()).toMatchObject({ cursor: firstPage, outlookWindow: week, revision: 1 });
  await drain(deadline - Date.now() + 5);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.read.mock.calls[1][0].url).toBe(firstPage);
});

test("usage-deferred calendar enrollment preserves the selected week and permits an explicit page", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  const now = Date.now();
  await set(6, 0, 0);
  const first = (await status()).cadence;
  expect(first).toMatchObject({ revision: 1, intervalHours: 6, usageDeferred: true });
  expect(first.nextAt).toBeGreaterThanOrEqual(now + 24 * hour);
  expect(first.nextAt).toBeLessThan(now + 24 * hour + 10);
  expect(await h.jobs()).toHaveLength(1);
  expect(await h.row()).toMatchObject({ revision: 0, outlookWindow: week });
  h.read.mockResolvedValueOnce(graphPage([meeting("saved", "2028-03-12")], firstPage, true));
  await h.refresh();
  await drain();
  const cached = await h.t.run(({ db }) => db.query("calendarEvents").collect());
  expect(cached).toHaveLength(1);
  const retryAt = now + 55 * hour;
  const row = (await h.row())!;
  await h.t.run(({ db }) => db.patch(row._id, { retryAt, consecutiveFailures: 1 }));
  await drain(now + 24 * hour - Date.now() + 10);
  const current = await status();
  expect(current).toMatchObject({ checkpointRevision: 1, retryAt, refreshState: "deferred",
    cadence: { usageDeferred: true, nextAt: retryAt } });
  expect(await h.row()).toMatchObject({ cursor: firstPage, consecutiveFailures: 1, outlookWindow: week });
  await expect(h.refresh(1)).rejects.toThrow("OUTLOOK_REFRESH_UNAVAILABLE");
  expect(await h.t.run(({ db }) => db.query("calendarEvents").collect())).toEqual(cached);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "");
  expect((await status()).cadence).toEqual(current.cadence);
  await set(1, 1, 1);
  expect((await status()).cadence).toEqual({ ...current.cadence, revision: 2, intervalHours: 1 });
  await drain(retryAt - Date.now() + 5);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(h.read.mock.calls[1][0].url).toBe(firstPage);
  const resumed = (await status()).cadence;
  expect(resumed).toEqual({ intervalHours: 1, revision: 2, nextAt: expect.any(Number) });
  expect(resumed.nextAt).toBeGreaterThanOrEqual(retryAt + hour);
  expect(resumed.nextAt).toBeLessThan(retryAt + hour + 10);
});

test("pressure stops a queued automatic Outlook read and later pages of an automatic replacement", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await drain();
  expect(h.read).not.toHaveBeenCalled();
  expect((await status()).cadence).toMatchObject({ usageDeferred: true });
  await h.refresh();
  await drain();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
  h.read.mockImplementationOnce(async () => {
    vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
    return graphPage([], firstPage, true);
  });
  await drain((await status()).cadence.nextAt - Date.now() + 5);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect(await h.row()).toMatchObject({ revision: 1, cursor: terminal, outlookWindow: week });
  expect((await status()).cadence).toMatchObject({ usageDeferred: true });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
});

test.each([false, true])("a saved calendar deferral keeps one wake when an old read starts, manual promotion %s", async manual => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await set(6, 1, 0);
  const held = (await h.row())!.outlookCadence;
  expect(held?.usageDeferred).toBe(true);
  if (manual) await h.refresh();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "");
  await drain();
  expect(h.read).toHaveBeenCalledTimes(manual ? 1 : 0);
  expect((await h.row())!.outlookCadence).toEqual(held);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
});

test.each(["manual first", "manual joins", "automatic only"])("stopping a cadence preserves explicit owner work: %s", async order => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  if (order === "manual first") await h.refresh();
  await set(6, 0, 0);
  if (order === "manual joins") await h.refresh();
  await set(0, 1, 0);
  await drain(6 * hour);
  expect(h.read).toHaveBeenCalledTimes(order === "automatic only" ? 0 : 1);
});

test("a stopped cadence cannot apply an automatic response already in flight", async () => {
  const h = await setup(), { set, drain, status } = cadenceHarness(h);
  h.read.mockImplementationOnce(async () => {
    await set(0, 1, 0);
    return graphPage([meeting("late", "2028-03-12")], terminal);
  });
  await set(24, 0, 0);
  await drain();
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(await h.t.run(({ db }) => db.query("calendarEvents").collect())).toEqual([]);
  expect((await status()).cadence).toEqual({ revision: 2, intervalHours: 0 });
  expect((await h.row())?.lastSuccessAt).toBeUndefined();
  await drain(24 * hour);
  expect(h.read).toHaveBeenCalledTimes(1);
});

test("changing an active frequency replaces the wake without fetching early", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  await drain();
  const position = (await h.row())!;
  const oldWake = (await h.jobs()).find(job => job.state.kind === "pending")!;
  await set(24, 1, 1);
  await drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.row())?.revision).toBe(position.revision);
  expect((await h.row())?.cursor).toBe(position.cursor);
  expect((await h.jobs()).find(job => job._id === oldWake._id)?.state.kind).toBe("canceled");
  const { nextAt } = (await status()).cadence;
  await drain(nextAt - Date.now() + 5);
  expect(h.read).toHaveBeenCalledTimes(2);
});

test.each(["refresh", "keep", "wake"])("%s cannot revive a failed automatic action", async choice => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  if (choice === "keep") {
    await h.refresh();
    await h.finish();
    vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  }
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "");
  const revision = choice === "keep" ? 1 : 0;
  await set(1, 0, revision);
  await drain();
  expect((await status()).cadence).toMatchObject({ intervalHours: 0, stopReason: "read_failed" });
  const count = h.read.mock.calls.length;
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  if (choice === "refresh") await h.refresh(revision);
  else if (choice === "keep") await h.client.mutation(anyApi.connections.cancelOutlookWindow, { ...h.target, calendarId: "team",
    expectedRevision: 2, expectedCheckpointRevision: revision, operationId: crypto.randomUUID() });
  await drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(count + Number(choice === "refresh"));
  expect((await status()).cadence).toMatchObject({ intervalHours: 0, stopReason: "read_failed" });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toEqual([]);
  const stopped = await status();
  await set(6, stopped.cadence.revision, stopped.checkpointRevision);
  expect((await status()).cadence).not.toHaveProperty("stopReason");
});

test("automatic rate limits defer one wake, stop on exhaustion, and remain off after a manual reset", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  h.read.mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 2 * hour });
  await set(1, 0, 0);
  await drain();
  const delayed = await status();
  expect(delayed.refreshState).toBe("deferred");
  expect(delayed.cadence.nextAt).toBe(delayed.retryAt);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toHaveLength(1);
  await drain(hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  h.read.mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 25 * hour });
  await drain(delayed.retryAt - Date.now() + 10);
  expect(h.read).toHaveBeenCalledTimes(2);
  const exhausted = await status();
  expect(exhausted.refreshState).toBe("exhausted");
  expect(exhausted.cadence).toEqual({ revision: 2, intervalHours: 0 });
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toEqual([]);
  await drain(25 * hour);
  await h.t.mutation(internal.integrationSync.retry, { ...h.address, stream: "calendar_events", scopeId: "team",
    expectedConnectionRevision: 2, expectedCheckpointRevision: 2 });
  await drain(hour);
  expect(h.read).toHaveBeenCalledTimes(2);
  expect((await status()).cadence.intervalHours).toBe(0);
});

test("explicit calendar re-enrollment after a failed automatic read waits for pressure to clear", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "");
  await set(1, 0, 0);
  await drain();
  expect((await status()).cadence.stopReason).toBe("read_failed");
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await set(6, 1, 0);
  expect((await status()).cadence).toMatchObject({ intervalHours: 6, usageDeferred: true });
  expect(h.read).not.toHaveBeenCalled();
});

test.each(["pause","owner transfer","scope removed"])("cadence cannot continue after %s", async change => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  await drain();
  if (change === "pause") {
    await h.client.mutation(anyApi.connections.pause, { ...h.target, expectedRevision: 2, operationId: crypto.randomUUID() });
    await h.client.mutation(anyApi.connections.resume, { ...h.target, expectedRevision: 3, operationId: crypto.randomUUID() });
  } else if (change === "owner transfer") {
    await h.t.run(async ({ db }) => db.patch(h.conn.workspaceId, { ownerId: await db.insert("users", {}) }));
  } else {
    await h.t.run(({ db }) => db.patch(h.conn._id, { scopeIds: ["second"] }));
  }
  await drain(2 * hour);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect((await h.row())?.outlookCadence?.intervalHours).toBe(0);
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toEqual([]);
});

test("one automatic page per interval and Keep saved week does not undo itself at the next wake", async () => {
  const h = await setup(), { set, status, drain } = cadenceHarness(h);
  h.read.mockResolvedValueOnce({ kind: "page", graphPage: { value: [], "@odata.nextLink": firstPage } });
  await set(1, 0, 0);
  await drain();
  expect((await status()).hasMore).toBe(true);
  await drain(hour);
  expect(h.read.mock.calls[1][0].url).toBe(firstPage);
  const before = (await h.row())!;
  vi.setSystemTime(new Date("2028-03-18T08:00Z"));
  await h.refresh(before.revision, { advanceWindow: true });
  await h.client.mutation(anyApi.connections.cancelOutlookWindow, { ...h.target, calendarId: "team", expectedRevision: 2,
    expectedCheckpointRevision: before.revision, operationId: crypto.randomUUID() });
  await drain(hour);
  expect(h.read.mock.calls.at(-1)![0].url).toBe(terminal);
  expect((await status()).cadence.intervalHours).toBe(1);
  vi.setSystemTime(new Date("2028-03-19T08:00Z"));
  h.read.mockResolvedValueOnce(graphPage([], secondTerminal));
  await drain(hour);
  expect(h.read.mock.calls.at(-1)![0].url).toContain("startDateTime=2028-03-19T05");
  expect((await h.row())?.cursor).toBe(secondTerminal);
});

test("Keep saved week on a queued automatic rollover keeps the cadence active", async () => {
  const h = await setup(), { set, drain, status } = cadenceHarness(h);
  await set(24, 0, 0);
  await drain();
  const row = (await h.row())!;
  const wake = row.outlookCadence!;
  vi.setSystemTime(new Date(wake.nextAt!));
  await h.t.mutation(anyApi.connections.wakeOutlookCadence, { checkpointId: row._id, cadenceRevision: wake.revision,
    dueAt: wake.nextAt });
  expect((await status()).nextWindow).toBeDefined();
  await h.client.mutation(anyApi.connections.cancelOutlookWindow, { ...h.target, calendarId: "team", expectedRevision: 2,
    expectedCheckpointRevision: row.revision, operationId: crypto.randomUUID() });
  expect((await status()).cadence.intervalHours).toBe(24);
  expect(h.read).toHaveBeenCalledTimes(1);
});

test("a new opt-in respects a week kept manually earlier on the same local date", async () => {
  const h = await queuedWeekChange(), { set, drain } = cadenceHarness(h);
  await h.cancel(1);
  await set(1, 0, 2);
  await drain();
  expect(h.read.mock.calls.at(-1)![0].url).toBe(terminal);
});

test("cadence enrollment requires selected calendar, approved interval, and current authority on replay", async () => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  const operationId = crypto.randomUUID();
  await expect(set(2, 0, 0)).rejects.toThrow();
  await expect(set(1, 0, 0, { calendarId: "unselected" })).rejects.toThrow();
  const other = await h.t.run(({ db }) => db.insert("users", {}));
  await expect(h.t.withIdentity({ subject: other }).mutation(anyApi.connections.setOutlookCadence, { ...h.target,
    calendarId: "team", expectedCheckpointRevision: 0, expectedCadenceRevision: 0, expectedRevision: 2, intervalHours: 1,
    operationId })).rejects.toThrow();
  expect(await h.jobs()).toEqual([]);
  const receipt = await set(6, 0, 0, { operationId });
  expect(await set(6, 0, 0, { operationId })).toEqual(receipt);
  await h.t.run(({ db }) => db.patch(h.conn._id, { grantedScopes: [] }));
  await expect(set(6, 0, 0, { operationId })).rejects.toThrow();
  await drain(6 * hour);
  expect(h.read).not.toHaveBeenCalled();
  expect((await h.jobs()).filter(j => j.state.kind === "pending")).toEqual([]);
});

test("a superseded or duplicated server wake cannot queue another provider read", async () => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  await drain();
  const old = (await h.row())!, first = old.outlookCadence!;
  await set(6, 1, old.revision);
  vi.setSystemTime(new Date(first.nextAt!));
  await h.t.mutation(anyApi.connections.wakeOutlookCadence, { checkpointId: old._id, cadenceRevision: first.revision, dueAt: first.nextAt });
  expect(h.read).toHaveBeenCalledTimes(1);
  const current = (await h.row())!.outlookCadence!;
  vi.setSystemTime(new Date(current.nextAt!));
  const args = { checkpointId: old._id, cadenceRevision: current.revision, dueAt: current.nextAt };
  await Promise.all([h.t.mutation(anyApi.connections.wakeOutlookCadence, args), h.t.mutation(anyApi.connections.wakeOutlookCadence, args)]);
  await drain();
  expect(h.read).toHaveBeenCalledTimes(2);
});

test("an invalidated Outlook wake finishes without canceling its own pending mutation", async () => {
  const h = await setup(), { set, drain } = cadenceHarness(h);
  await set(1, 0, 0);
  await drain();
  const row = (await h.row())!, wake = row.outlookCadence!;
  await h.t.run(({ db }) => db.patch(h.conn._id, { grantedScopes: [] }));
  vi.setSystemTime(new Date(wake.nextAt!));
  const args = { checkpointId: row._id, cadenceRevision: wake.revision, dueAt: wake.nextAt };
  await h.t.mutation(anyApi.connections.wakeOutlookCadence, args);
  expect((await h.jobs()).find(j => j._id === wake.wakeJobId)?.state.kind).toBe("pending");
  await h.t.mutation(anyApi.connections.wakeOutlookCadence, args);
  await drain();
  expect((await h.row())?.outlookCadence?.intervalHours).toBe(0);
  expect(h.read).toHaveBeenCalledTimes(1);
});
