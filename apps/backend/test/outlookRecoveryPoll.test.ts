import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import type { ReadOutlookDelta } from "../convex/model/outlookDeltaPoll";
import { defineOutlookRecoveryPoll } from "../convex/model/outlookRecoveryPoll";
import { sealProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const viewWindow = { startAt: Date.UTC(2028, 0, 1), endAt: Date.UTC(2028, 0, 2) };
const base = "https://graph.microsoft.com/v1.0/me/calendars/a%2B1/calendarView/delta";
const initial = base + "()?startDateTime=2028-01-01T00%3A00%3A00.000Z&endDateTime=2028-01-02T00%3A00%3A00.000Z";
const expired = base + "?$deltatoken=expired";
const next = base + "?%24skiptoken=One%2B%2F%3D";
const terminal = base + "?$deltatoken=fresh";
const event = { id: "old", lastModifiedDateTime: "2028-01-01T00:01:00Z", isCancelled: false, type: "singleInstance",
  isAllDay: false, start: { dateTime: "2028-01-01T10:00:00", timeZone: "UTC" },
  end: { dateTime: "2028-01-01T11:00:00", timeZone: "UTC" }, showAs: "busy", subject: "private-subject",
  body: "private-body", attendees: ["private-attendee"] };
const page = (value: unknown[], link: string, more = false) => ({ kind: "page" as const,
  graphPage: { value, [more ? "@odata.nextLink" : "@odata.deltaLink"]: link } });

async function fixture(read: ReadOutlookDelta) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/outlookSync.ts": () => import("../convex/outlookSync"),
    "../convex/offlineOutlook.ts": async () => ({ recover: defineOutlookRecoveryPoll(read) }),
  } });
  const connection = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId, publicId: "connection",
      provider: "outlook", accountId: "viewer", requestedScopes: ["Calendars.ReadBasic"], scopeIds: ["a+1", "b"],
      metadataPolicy: "busy_only", state: "reauthorization_required" });
    return (await db.get(id))!;
  });
  const address = { workspaceId: connection.workspaceId, connectionId: connection._id };
  const envelope = await sealProviderTokens(connection, 1, { accessToken: "synthetic-access", refreshToken: "unused" });
  await t.mutation(internal.integrationSecrets.store, { ...address, ...envelope, expectedConnectionRevision: 1,
    expectedSecretRevision: 0, accountId: "viewer", provider: "outlook", grantedScopes: ["Calendars.ReadBasic"] });
  const scope = { ...address, accountId: "viewer", calendarId: "a+1", expectedConnectionRevision: 2 };
  await t.mutation(internal.outlookSync.applyGraphPage, { ...scope, viewWindow, expectedCheckpointRevision: 0,
    requestCursor: null, graphPage: page([event], expired).graphPage });
  const syncScope = { ...address, scopeId: "a+1", stream: "calendar_events" as const, expectedConnectionRevision: 2 };
  await t.mutation(internal.integrationSync.expireOutlookCursor, { ...syncScope, accountId: "viewer",
    requestCursor: expired, outlookWindow: viewWindow, expectedCheckpointRevision: 1 });
  const recover = (revision = 2, overrides = {}) => t.action(anyApi.offlineOutlook.recover,
    { ...scope, expectedCheckpointRevision: revision, ...overrides });
  const state = () => t.run(async ({ db }) => ({ events: await db.query("calendarEvents").collect(),
    versions: await db.query("outlookEventVersions").collect(), checkpoint: (await db.query("syncCheckpoints").unique())!,
    connection: (await db.get(connection._id))! }));
  return { t, address, syncScope, recover, state };
}

test("one recovery starts at the bound view, follows the exact next link and publishes only a complete replacement", async () => {
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce(page([{ ...event, id: "new" }], next, true));
  const h = await fixture(read);
  const before = await h.state();
  read.mockImplementationOnce(async () => {
    expect(await h.state()).toEqual(before);
    return page([{ ...event, id: "new2" }], terminal);
  });
  expect(await h.recover()).toEqual({ state: "recovered", revision: 3, applied: 3 });
  expect(read.mock.calls).toEqual([initial, next].map(url => [{ url, method: "GET", redirect: "error",
    headers: { Prefer: "odata.maxpagesize=50" } }, "synthetic-access"]));
  const result = await h.state();
  expect(result.checkpoint).toMatchObject({ revision: 3, cursor: terminal, outlookWindow: viewWindow });
  expect(result.checkpoint.outlookRecoveryOwnerId).toBeUndefined();
  expect(result.events.filter(e => !e.deletedAt).map(e => e.externalEventId).sort()).toEqual(["new", "new2"]);
  expect(JSON.stringify(result.events)).not.toMatch(/private-|synthetic-access/);
});

test.each(["foreign link", "cursor loop", "duplicate", "expired cursor", "oversize", "fifth page", "transport error"] as const)(
  "a partial replacement with %s keeps the old view and consumes one retry", async failure => {
    const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce(page([{ ...event, id: "new" }], next, true));
    if (failure === "foreign link") read.mockResolvedValueOnce(page([], terminal.replace("a%2B1", "b")));
    if (failure === "cursor loop") read.mockResolvedValueOnce(page([], next, true));
    if (failure === "duplicate") read.mockResolvedValueOnce(page([{ ...event, id: "new" }], terminal));
    if (failure === "expired cursor") read.mockResolvedValueOnce(page([], expired));
    if (failure === "oversize") read.mockResolvedValueOnce(page(Array.from({ length: 51 }, (_, n) => ({ ...event, id: "e" + n })), terminal));
    if (failure === "fifth page") for (let n = 2; n <= 4; n++) read.mockResolvedValueOnce(page([], next + n, true));
    if (failure === "transport error") read.mockRejectedValueOnce(Error("private-provider-diagnostic"));
    const h = await fixture(read);
    const before = await h.state();
    expect(await h.recover()).toEqual({ state: "transient", revision: 3 });
    const after = await h.state();
    expect(after.events).toEqual(before.events);
    expect(after.versions).toEqual(before.versions);
    expect(after.checkpoint).toMatchObject({ cursor: expired, revision: 3, outlookRecoveryOwnerId: before.connection.userId,
      lastSuccessAt: before.checkpoint.lastSuccessAt, consecutiveFailures: 1 });
    expect(await h.recover(3)).toEqual({ state: "deferred", retryAt: after.checkpoint.retryAt });
    expect(read).toHaveBeenCalledTimes(failure === "fifth page" ? 4 : 2);
  });

test.each(["pause after next", "pause after last", "rate limit", "owner", "consent"] as const)(
  "recovery stops when %s changes the approved scope during a read", async change => {
    const read = vi.fn<ReadOutlookDelta>();
    const h = await fixture(read);
    const before = await h.state();
    read.mockImplementationOnce(async () => {
      if (change.startsWith("pause")) await h.t.run(({ db }) => db.patch(h.address.connectionId, { state: "paused", revision: 3 }));
      if (change === "owner") await h.t.run(async ({ db }) => db.patch(before.checkpoint._id,
        { outlookRecoveryOwnerId: await db.insert("users", {}) }));
      if (change === "consent") await h.t.run(({ db }) => db.patch(h.address.connectionId, { grantedScopes: [] }));
      if (change === "rate limit") await h.t.mutation(internal.integrationSync.record, { ...h.syncScope,
        expectedCheckpointRevision: 2, outcome: { kind: "rate_limited", retryAfterMs: 90_000 } });
      return change === "pause after last" ? page([], terminal) : page([], next, true);
    });
    await expect(h.recover()).rejects.toThrow();
    const after = await h.state();
    expect(after.events).toEqual(before.events);
    expect(after.versions).toEqual(before.versions);
    expect(after.checkpoint.lastSuccessAt).toBe(before.checkpoint.lastSuccessAt);
    if (change === "rate limit") expect(await h.recover(3)).toEqual({ state: "deferred", retryAt: after.checkpoint.retryAt });
    expect(read).toHaveBeenCalledTimes(1);
  });

test("a provider retry on page two waits and restarts the original window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce(page([], next, true))
    .mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 90_000 })
    .mockResolvedValueOnce(page([], terminal));
  const h = await fixture(read);
  expect(await h.recover()).toEqual({ state: "rate_limited", revision: 3 });
  const { checkpoint } = await h.state();
  expect(checkpoint.retryAt).toBe(checkpoint.lastErrorAt! + 90_000);
  expect(await h.recover(3)).toEqual({ state: "deferred", retryAt: checkpoint.retryAt });
  vi.setSystemTime(checkpoint.retryAt! + 1);
  expect(await h.recover(3)).toEqual({ state: "recovered", revision: 4, applied: 1 });
  expect(read.mock.calls.map(([r]) => r.url)).toEqual([initial, next, initial]);
});

test("four full pages replace the old view exactly once", async () => {
  const read = vi.fn<ReadOutlookDelta>();
  for (let n = 0; n < 4; n++) {
    const entries = Array.from({ length: 50 }, (_, i) => ({ ...event, id: "e" + (n * 50 + i) }));
    read.mockResolvedValueOnce(page(entries, n === 3 ? terminal : next + n, n !== 3));
  }
  const h = await fixture(read);
  expect(await h.recover()).toEqual({ state: "recovered", revision: 3, applied: 201 });
  expect((await h.state()).events.filter(row => row.deletedAt === undefined)).toHaveLength(200);
  expect(read).toHaveBeenCalledTimes(4);
});

test("exhaustion and reauthorization preserve the recovery marker", async () => {
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValue({ kind: "error", status: 429, retryAfterMs: 172_800_000 });
  const h = await fixture(read);
  expect(await h.recover()).toEqual({ state: "rate_limited", revision: 3 });
  const exhausted = await h.state();
  expect(await h.recover(3)).toEqual({ state: "exhausted", retryAt: exhausted.checkpoint.retryAt });
  expect(read).toHaveBeenCalledTimes(1);
  const unauthorized = await fixture(async () => ({ kind: "error", status: 401, code: "private-diagnostic" }));
  expect(await unauthorized.recover()).toEqual({ state: "unauthorized", revision: 3 });
  const after = await unauthorized.state();
  expect(after.connection.state).toBe("reauthorization_required");
  expect(after.checkpoint).toMatchObject({ outlookRecoveryOwnerId: after.connection.userId, cursor: expired,
    lastError: { code: "unauthorized" } });
});

test("unbound, stale, healthy, switched account and switched window never issue a GET", async () => {
  const read = vi.fn<ReadOutlookDelta>();
  const h = await fixture(read);
  const { checkpoint } = await h.state();
  await expect(h.recover(1)).rejects.toThrow();
  for (const overrides of [{ calendarId: "b" }, { accountId: "someone" }, { viewWindow: { ...viewWindow, endAt: viewWindow.endAt + 1 } }]) {
    await expect(h.recover(2, overrides)).rejects.toThrow();
  }
  await h.t.run(({ db }) => db.patch(checkpoint._id, { outlookWindow: undefined }));
  await expect(h.recover(2, { viewWindow })).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(checkpoint._id, { outlookWindow: viewWindow, outlookRecoveryOwnerId: undefined }));
  await expect(h.recover()).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
