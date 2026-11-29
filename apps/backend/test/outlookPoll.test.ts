import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { graphCursor } from "../convex/model/outlookDelta";
import { defineOutlookDeltaPoll, type ReadOutlookDelta } from "../convex/model/outlookDeltaPoll";
import { sealProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const viewWindow = { startAt: Date.parse("2028-01-01T00:00Z"), endAt: Date.parse("2028-01-02T00:00Z") };
const base = "https://graph.microsoft.com/v1.0/me/calendars/a%2B1/calendarView/delta";
const next = base + "?%24skiptoken=Ab%2B%2F1%3D";
const terminal = base + "?$deltatoken=round";
const event = { id: "event", lastModifiedDateTime: "2028-01-01T00:01:00Z", isCancelled: false, type: "singleInstance",
  isAllDay: false, start: { dateTime: "2028-01-01T10:00:00", timeZone: "UTC" },
  end: { dateTime: "2028-01-01T11:00:00", timeZone: "UTC" }, showAs: "busy", subject: "private", body: "private" };
const first = { value: [event], "@odata.nextLink": next };
const last = { value: [], "@odata.deltaLink": terminal };

async function fixture(read: ReadOutlookDelta, expiresAt?: number) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/outlookSync.ts": () => import("../convex/outlookSync"),
    "../convex/offlineOutlook.ts": async () => ({ poll: defineOutlookDeltaPoll(read) }),
  } });
  const connection = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId, publicId: "connection",
      provider: "outlook", accountId: "viewer", requestedScopes: ["Calendars.ReadBasic"], scopeIds: ["a+1", "b", ".."],
      metadataPolicy: "busy_only", state: "reauthorization_required" });
    return (await db.get(id))!;
  });
  const address = { workspaceId: connection.workspaceId, connectionId: connection._id };
  const envelope = await sealProviderTokens(connection, 1, { accessToken: "synthetic-access", refreshToken: "unused", expiresAt });
  await t.mutation(internal.integrationSecrets.store, { ...address, ...envelope, expectedConnectionRevision: 1,
    expectedSecretRevision: 0, accountId: "viewer", provider: "outlook", grantedScopes: ["Calendars.ReadBasic"] });
  const scope = { ...address, accountId: "viewer", calendarId: "a+1", expectedConnectionRevision: 2, viewWindow };
  const poll = (revision: number, overrides = {}) => t.action(anyApi.offlineOutlook.poll,
    { ...scope, expectedCheckpointRevision: revision, ...overrides });
  const state = () => t.run(async ({ db }) => ({ events: await db.query("calendarEvents").collect(),
    checkpoints: await db.query("syncCheckpoints").collect(), versions: await db.query("outlookEventVersions").collect(),
    connection: await db.get(connection._id) }));
  return { t, address, scope, poll, state };
}

test("one bounded GET uses the selected calendar, then the exact opaque continuation", async () => {
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce({ kind: "page", graphPage: first })
    .mockResolvedValueOnce({ kind: "page", graphPage: last });
  const h = await fixture(read);
  expect(await h.poll(0)).toEqual({ state: "applied", revision: 1, hasNextPage: true });
  await expect(h.poll(1, { viewWindow: { ...viewWindow, startAt: viewWindow.startAt - 1 } })).rejects.toThrow();
  expect(await h.poll(1)).toEqual({ state: "applied", revision: 2, hasNextPage: false });
  const urls = [base + "()?startDateTime=2028-01-01T00%3A00%3A00.000Z&endDateTime=2028-01-02T00%3A00%3A00.000Z", next];
  expect(read.mock.calls).toEqual(urls.map(url => [{ method: "GET", url, redirect: "error",
    headers: { Prefer: "odata.maxpagesize=50" } }, "synthetic-access"]));
  const result = await h.state();
  expect(result.checkpoints[0]).toMatchObject({ cursor: terminal, revision: 2, outlookWindow: viewWindow });
  expect(result.events).toHaveLength(1);
  expect(JSON.stringify(result.events)).not.toContain("private");
});

test("invalid consent, resource, revision, saved cursor and window all block the transport", async () => {
  const read = vi.fn<ReadOutlookDelta>();
  const h = await fixture(read);
  for (const overrides of [{ calendarId: ".." }, { calendarId: "other" }, { accountId: "other" },
    { expectedConnectionRevision: 3 }, { viewWindow: { startAt: 1, endAt: 368 * 86_400_000 } }]) {
    await expect(h.poll(0, overrides)).rejects.toThrow();
  }
  await expect(h.poll(1)).rejects.toThrow();
  await h.t.mutation(internal.integrationSync.record, { ...h.address, stream: "calendar_events", scopeId: "a+1",
    expectedConnectionRevision: 2, expectedCheckpointRevision: 0, outlookWindow: viewWindow,
    outcome: { kind: "success", cursor: next.replace("graph.microsoft.com", "elsewhere.example") } });
  await expect(h.poll(1)).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.address.connectionId, { grantedScopes: ["Calendars.ReadWrite"] }));
  await expect(h.poll(0, { calendarId: "b" })).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

test("continuations require the literal Graph endpoint and exactly one token", () => {
  const sdk = base + "()?%24skipToken=Mixed%2b%2F99%3D";
  const terminal = base + "()?$deltaToken=Round%2f3";
  expect(graphCursor(sdk, "a+1", undefined, "$skiptoken")).toBe(sdk);
  expect(graphCursor(terminal, "a+1", undefined, "$deltatoken")).toBe(terminal);
  expect(() => graphCursor(sdk, "a+1", undefined, "$deltatoken")).toThrow("INVALID_OUTLOOK_DELTA_PAGE");
  expect(() => graphCursor(terminal, "a+1", undefined, "$skiptoken")).toThrow("INVALID_OUTLOOK_DELTA_PAGE");
  for (const url of [next.replace("/v1.0/", "/unrelated/../v1.0/"), next.replace("/v1.0/", "/%2e/v1.0/"),
    next.replace("a%2B1", "b"), next.replace("a%2B1", "%"), next.replace("/me/", "/users/"),
    next.replace(".com/", ".com:443/"), next.replace("https://", "https://any@"), next + "#",
    next + "&$skiptoken=second", next + "&$select=body", sdk.replace("a%2B1", "b"),
    sdk + "&$skiptoken=second", sdk + "&$deltaToken=second", sdk.replace("skipToken", "SKIPTOKEN"),
    sdk.replace("()", "(arg)"), sdk.replace("()", "%28%29")]) {
    expect(() => graphCursor(url, "a+1")).toThrow("INVALID_OUTLOOK_DELTA_PAGE");
  }
});

test("an unbound primary-calendar cursor needs trusted primary identity and cannot adopt new dates", async () => {
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValue({ kind: "error", status: 410, code: "syncStateNotFound" });
  const h = await fixture(read);
  const cursor = next.replace("/calendars/a%2B1", "");
  await h.t.mutation(internal.integrationSync.record, { ...h.address, stream: "calendar_events", scopeId: "a+1",
    expectedConnectionRevision: 2, expectedCheckpointRevision: 0, outcome: { kind: "success", cursor } });
  await expect(h.poll(1, { primaryCalendarId: "a+1" })).rejects.toThrow("OUTLOOK_WINDOW_CONFLICT");
  await expect(h.poll(1, { viewWindow: undefined })).rejects.toThrow("INVALID_OUTLOOK_DELTA_PAGE");
  const result = await h.poll(1, { primaryCalendarId: "a+1", viewWindow: undefined });
  expect(result).toMatchObject({ state: "resync_required" });
  expect(read.mock.calls.map(([request]) => request.url)).toEqual([cursor]);
  expect((await h.state()).checkpoints[0]!.outlookWindow).toBeUndefined();
});

test.each(["page", "expiry", "unauthorized"] as const)("a concurrent advance wins against a late %s", async kind => {
  const h = await fixture(async ({ url }) => {
    if (url !== next) return { kind: "page", graphPage: first };
    await h.t.mutation(internal.outlookSync.applyGraphPage, { ...h.scope, expectedCheckpointRevision: 1,
      requestCursor: next, graphPage: last });
    if (kind === "page") return { kind, graphPage: { ...last, value: [{ id: "event", "@removed": { reason: "deleted" } }] } };
    return kind === "expiry" ? { kind: "error", status: 410, code: "syncStateNotFound" } : { kind: "error", status: 401 };
  });
  await h.poll(0);
  await expect(h.poll(1)).rejects.toThrow();
  const result = await h.state();
  expect(result.checkpoints[0]).toMatchObject({ revision: 2, cursor: terminal });
  expect(result.checkpoints[0]!.outlookRecoveryOwnerId).toBeUndefined();
  expect(result.events).toHaveLength(1);
  expect(result.connection?.state).toBe("active");
});

test("an envelope bound to a different account never reaches the transport", async () => {
  const read = vi.fn<ReadOutlookDelta>();
  const h = await fixture(read);
  await h.t.run(({ db }) => db.patch(h.address.connectionId, { accountId: "other" }));
  await expect(h.poll(0, { accountId: "other" })).rejects.toThrow("PROVIDER_SECRET_UNAVAILABLE");
  expect(read).not.toHaveBeenCalled();
  expect((await h.state()).checkpoints).toEqual([]);
});

test("explicit position expiry preserves the view and marks only the requested calendar", async () => {
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce({ kind: "page", graphPage: first })
    .mockResolvedValueOnce({ kind: "error", status: 410, code: "SyncStateNotFound" });
  const h = await fixture(read);
  await h.poll(0);
  await h.t.mutation(internal.outlookSync.applyGraphPage, { ...h.scope, calendarId: "b", expectedCheckpointRevision: 0,
    requestCursor: null, graphPage: { value: [event], "@odata.deltaLink": terminal.replace("a%2B1", "b") } });
  const before = await h.state();
  expect(await h.poll(1)).toMatchObject({ state: "resync_required", revision: 2 });
  expect(await h.poll(2)).toMatchObject({ state: "resync_required" });
  const after = await h.state();
  expect(after.events).toEqual(before.events);
  expect(after.versions).toEqual(before.versions);
  const other = after.checkpoints.find(c => c.stream === "calendar_events:b");
  expect(other).toEqual(before.checkpoints.find(c => c.stream === "calendar_events:b"));
  expect(after.checkpoints.find(c => c.stream === "calendar_events:a+1")).toMatchObject({ cursor: next,
    outlookWindow: viewWindow, lastSuccessAt: before.checkpoints[0]!.lastSuccessAt, lastError: { code: "outlook_cursor_expired" } });
  expect(read).toHaveBeenCalledTimes(2);
});

test.each(["page", "throw", "expiry", "unauthorized"] as const)("a pause during a read discards %s", async kind => {
  const h = await fixture(async ({ url }) => {
    if (url !== next) return { kind: "page", graphPage: first };
    await h.t.run(({ db }) => db.patch(h.address.connectionId, { state: "paused", revision: 3 }));
    if (kind === "throw") throw Error("sensitive");
    if (kind === "expiry") return { kind: "error", status: 410, code: "syncStateNotFound" };
    if (kind === "unauthorized") return { kind: "error", status: 401 };
    return { kind: "page", graphPage: last };
  });
  await h.poll(0);
  const before = await h.state();
  await expect(h.poll(1)).rejects.toThrow();
  const after = await h.state();
  expect(after.checkpoints).toEqual(before.checkpoints);
  expect(after.events).toEqual(before.events);
  expect(after.connection?.state).toBe("paused");
});

test("a first request cannot expire a cursor, and failures keep the bound and obey the retry budget", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const read = vi.fn<ReadOutlookDelta>().mockResolvedValueOnce({ kind: "error", status: 410, code: "syncStateNotFound" })
    .mockResolvedValueOnce({ kind: "page", graphPage: first })
    .mockResolvedValueOnce({ kind: "error", status: 410, code: "private" })
    .mockResolvedValueOnce({ kind: "error", status: 429, retryAfterMs: 180_000 })
    .mockResolvedValueOnce({ kind: "page", graphPage: { ...last, error: { code: "private" } } })
    .mockResolvedValueOnce({ kind: "page", graphPage: { ...last, value: [{ ...event, showAs: "free" }] } })
    .mockRejectedValueOnce(Error("private"));
  const h = await fixture(read);
  expect(await h.poll(0)).toMatchObject({ state: "transient" });
  expect(await h.poll(1)).toMatchObject({ state: "deferred" });
  vi.setSystemTime((await h.state()).checkpoints[0]!.retryAt! + 1);
  expect(await h.poll(1)).toMatchObject({ state: "applied" });
  const before = await h.state();
  for (let revision = 2; revision <= 6; revision++) {
    expect(await h.poll(revision)).toMatchObject({ state: revision === 3 ? "rate_limited" : "transient" });
    const row = (await h.state()).checkpoints[0]!;
    expect(row).toMatchObject({ revision: revision + 1, cursor: next, outlookWindow: viewWindow });
    if (revision === 3) expect(row.retryAt).toBe(row.lastErrorAt! + 180_000);
    expect(JSON.stringify(row)).not.toContain("private");
    if (row.retryAt) vi.setSystemTime(row.retryAt + 1);
  }
  expect(await h.poll(7)).toMatchObject({ state: "exhausted" });
  expect(read).toHaveBeenCalledTimes(7);
  expect((await h.state()).events).toEqual(before.events);
});

test("an expired local token requests reauthorization without a read", async () => {
  const read = vi.fn<ReadOutlookDelta>();
  const h = await fixture(read, 1);
  expect(await h.poll(0)).toMatchObject({ state: "unauthorized" });
  expect((await h.state()).connection?.state).toBe("reauthorization_required");
  expect(read).not.toHaveBeenCalled();
});
