import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, onTestFinished, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { overlapFields } from "../convex/model/calendarOverlap";
import { eventsInRange, outlookMayBeStale } from "../convex/model/calendarStore";
import { visibleDayPlan } from "../convex/model/scheduling";
import { sealProviderTokens } from "../convex/model/providerTokens";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const startAt = Date.parse("2028-03-12T06:30:00Z");
const endAt = Date.parse("2028-03-12T07:30:00Z");
const timezone = "America/New_York";
const timed = { kind: "timed", externalEventId: "instance-one", sourceUpdatedAt: 100, startAt, endAt, timezone, availability: "busy" };
const removed = { kind: "removed", externalEventId: timed.externalEventId, sourceUpdatedAt: 100 };

async function setup(policy: "minimal" | "busy_only" = "minimal") {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/calendar.ts": () => import("../convex/calendar"),
    "../convex/outlookSync.ts": () => import("../convex/outlookSync"),
  } });
  const scope = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const connectionId = await db.insert("integrationConnections", {
      ...recordVersion, workspaceId, publicId: "outlook", userId, provider: "outlook", accountId: "owner-account",
      scopeIds: ["a", "b"], requestedScopes: ["Calendars.ReadBasic"], grantedScopes: ["Calendars.ReadBasic"],
      metadataPolicy: policy, state: "active",
    });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "synthetic", iv: "synthetic" });
    await db.patch(connectionId, { secretRef });
    return { userId, workspaceId, connectionId };
  });
  const page = (revision: number, changes: Record<string, unknown>[], overrides = {}) => t.mutation(anyApi.outlookSync.applyPage, {
    workspaceId: scope.workspaceId, connectionId: scope.connectionId, expectedConnectionRevision: 1, calendarId: "a",
    accountId: "owner-account", expectedCheckpointRevision: revision, nextCursor: "page-" + revision, changes, ...overrides,
  });
  const state = () => t.run(async ({ db }) => ({
    events: await db.query("calendarEvents").collect(), versions: await db.query("outlookEventVersions").collect(),
    checkpoints: await db.query("syncCheckpoints").collect(),
  }));
  const graphPage = (revision: number, requestCursor: string | null, graphPage: object, overrides = {}) =>
    t.mutation(anyApi.outlookSync.applyGraphPage, { workspaceId: scope.workspaceId, connectionId: scope.connectionId,
      expectedConnectionRevision: 1, calendarId: "a", accountId: "owner-account",
      expectedCheckpointRevision: revision, requestCursor, graphPage, ...overrides });
  const delta = (revision: number, ...value: object[]) => graphPage(revision, revision ? deltaLink : null,
    { value, "@odata.deltaLink": deltaLink });
  const replacementScope = { workspaceId: scope.workspaceId, connectionId: scope.connectionId,
    accountId: "owner-account", expectedConnectionRevision: 1 };
  const expire = (revision = 1, overrides = {}) => t.mutation(anyApi.integrationSync.expireOutlookCursor,
    { ...replacementScope, expectedCheckpointRevision: revision, stream: "calendar_events", scopeId: "a",
      requestCursor: deltaLink, outlookWindow: viewWindow, ...overrides });
  const recover = (pages: {requestCursor: string | null; graphPage: object}[], overrides = {}) =>
    t.mutation(anyApi.outlookSync.recoverGraphView, { ...replacementScope, calendarId: "a",
      expectedCheckpointRevision: 2, expiredCursor: deltaLink, viewWindow, pages, ...overrides });
  return { t, ...scope, page, graphPage, delta, expire, recover, state };
}

const deltaPath = "https://graph.microsoft.com/v1.0/me/calendars/a/calendarView/delta";
const nextLink = deltaPath + "?$skiptoken=synthetic%2Bpage%3D";
const deltaLink = deltaPath + "?$deltatoken=synthetic%2Fround%3D";
const graphEvent = { id: "instance-one", type: "occurrence", seriesMasterId: "series",
  lastModifiedDateTime: "2028-03-10T00:00:00.1000000Z", showAs: "oof", isAllDay: false, isCancelled: false,
  start: { dateTime: "2028-03-12T06:30:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2028-03-12T07:30:00.0000000", timeZone: "UTC" },
  subject: "synthetic-private", bodyPreview: "synthetic-private", attendees: [{ name: "synthetic-private" }] };
const graphRemoval = { id: graphEvent.id, "@removed": { reason: "deleted" } };
const viewWindow = { startAt, endAt };
const replacementLink = deltaPath + "?$deltatoken=replacement";
const snapshot = (...value: object[]) => [{ requestCursor: null, graphPage: { value, "@odata.deltaLink": replacementLink } }];
const modifiedAt = (fraction: string) => "2028-03-10T00:00:00." + fraction + "Z";

test("partial Graph coverage warns for its owner and window until every selected page chain completes", async () => {
  const h = await setup();
  const other = await h.t.run(({ db }) => db.insert("users", {}));
  const stale = (range = viewWindow, userId = h.userId) =>
    h.t.run(({ db }) => outlookMayBeStale(db, h.workspaceId, userId, range));
  const nextB = nextLink.replace("/calendars/a/", "/calendars/b/");
  const deltaB = deltaLink.replace("/calendars/a/", "/calendars/b/");
  expect(await stale()).toBe(false);
  await h.graphPage(0, null, { value: [], "@odata.nextLink": nextLink }, { viewWindow });
  expect(await stale()).toBe(true);
  expect(await stale({ startAt: endAt, endAt: endAt + 1 })).toBe(false);
  expect(await stale(viewWindow, other)).toBe(false);
  await h.graphPage(0, null, { value: [], "@odata.nextLink": nextB }, { calendarId: "b", viewWindow });
  await expect(h.graphPage(1, nextLink, { value: [], "@odata.nextLink": nextLink }, { viewWindow })).rejects.toThrow();
  expect(await stale()).toBe(true);
  await h.graphPage(1, nextLink, { value: [], "@odata.deltaLink": deltaLink }, { viewWindow });
  expect(await stale()).toBe(true);
  await h.graphPage(1, nextB, { value: [], "@odata.deltaLink": deltaB }, { calendarId: "b", viewWindow });
  expect(await stale()).toBe(false);
});

test("a completed Outlook window warns on uncovered dates and preserves exact boundary coverage", async () => {
  const h = await setup();
  await h.graphPage(0, null, { value: [], "@odata.deltaLink": deltaLink }, { viewWindow });
  const stale = (range: typeof viewWindow) => h.t.run(({ db }) => outlookMayBeStale(db, h.workspaceId, h.userId, range));
  expect(await stale(viewWindow)).toBe(false);
  expect(await stale({ startAt: viewWindow.endAt, endAt: viewWindow.endAt + 1 })).toBe(true);
  expect(await stale({ startAt: viewWindow.startAt - 1, endAt: viewWindow.endAt })).toBe(true);
  const next = { startAt: viewWindow.endAt + 100, endAt: viewWindow.endAt + 200 };
  await h.t.run(async ({ db }) => {
    const [row] = await db.query("syncCheckpoints").collect();
    await db.patch(row._id, { outlookNextWindow: next, outlookPartialOwnerId: h.userId });
  });
  expect(await stale(next)).toBe(true);
  expect(await stale(viewWindow)).toBe(true);
  await h.t.run(({ db }) => db.patch(h.connectionId, { scopeIds: ["b"] }));
  expect(await stale(next)).toBe(false);
});

test.each(["a", "b"])("after restoring Outlook access, confirming calendar %s leaves its sibling stale", async first => {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const h = await setup("busy_only");
  const owner = h.t.withIdentity({ subject: h.userId });
  const placement = () => owner.query(anyApi.calendar.checkPlacement, { workspaceId: h.workspaceId, startAt, endAt });
  const nextFor = (id: string) => deltaLink.replace("/calendars/a/", "/calendars/" + id + "/");
  const { workspaceId, connectionId } = h;
  for (const id of ["a", "b"]) {
    await h.graphPage(0, null, { value: id === "a" ? [graphEvent] : [], "@odata.deltaLink": nextFor(id) }, { calendarId: id, viewWindow });
  }
  const fresh = await placement();
  expect(fresh.outlookMayBeStale).toBeUndefined();
  expect(fresh.conflicts).toHaveLength(1);
  expect(fresh.conflicts[0]).not.toHaveProperty("title");
  // These two pre-upgrade checkpoints retained their original windows and cursors.
  const before = await h.state();
  await h.t.run(async ({ db }) => {
    for (const row of before.checkpoints) await db.patch(row._id, { outlookConfirmedConnectionRevision: undefined });
  });
  expect(await placement()).toEqual(fresh);
  await h.t.mutation(anyApi.integrationSync.record, { workspaceId, connectionId, expectedConnectionRevision: 1,
    expectedCheckpointRevision: 1, scopeId: "a", stream: "calendar_events", outlookWindow: viewWindow, outcome: { kind: "unauthorized" } });
  const warned = { ...fresh, outlookMayBeStale: true };
  expect(await placement()).toEqual(warned);
  const old = (await h.t.run(({ db }) => db.get(connectionId)))!;
  const replaceCredential = first === "b";
  if (replaceCredential) {
    await h.t.run(async ({ db }) => {
      const secret = (await db.query("integrationSecrets").unique())!;
      await db.delete(secret._id);
      await db.patch(connectionId, { secretRef: undefined });
    });
  }
  const priorSecretRevision = replaceCredential ? 0 : 1;
  const credentials = await sealProviderTokens(old, priorSecretRevision + 1, { accessToken: "fresh-synthetic-access" });
  const restored = await h.t.mutation(anyApi.integrationSecrets.store, { workspaceId, connectionId,
    accountId: old.accountId, provider: "outlook", grantedScopes: ["Calendars.ReadBasic"], expectedConnectionRevision: 2,
    expectedSecretRevision: priorSecretRevision, ...credentials });
  expect(restored.connectionRevision).toBe(3);
  expect(await placement()).toEqual(warned);
  const confirm = (id: string, expectedConnectionRevision: number) => h.graphPage(id === "a" ? 2 : 1, nextFor(id),
    { value: [], "@odata.deltaLink": nextFor(id) }, { calendarId: id, viewWindow, expectedConnectionRevision });
  await expect(confirm(first, 1)).rejects.toThrow(/REVISION_CONFLICT/);
  await confirm(first, 3);
  expect(await placement()).toEqual(warned);
  if (first === "b") {
    // A 410 after sign-in must keep the warning until a whole replacement commits.
    await h.expire(2, { expectedConnectionRevision: 3 });
    expect(await placement()).toEqual(warned);
    await h.recover(snapshot(graphEvent), { expectedCheckpointRevision: 3, expectedConnectionRevision: 3 });
  } else {
    await confirm("b", 3);
  }
  expect(await placement()).toEqual(fresh);
  expect((await h.state()).events).toEqual(before.events);
});

test("an empty confirmed calendar warns its owner when the read grant or credential assignment is lost", async () => {
  const h = await setup();
  const owner = h.t.withIdentity({ subject: h.userId });
  const placement = () => owner.query(anyApi.calendar.checkPlacement, { workspaceId: h.workspaceId, startAt, endAt });
  await h.graphPage(0, null, { value: [], "@odata.deltaLink": deltaLink }, { viewWindow });
  expect(await placement()).toEqual({ conflicts: [] });
  await h.t.run(({ db }) => db.patch(h.connectionId, { grantedScopes: [] }));
  expect(await placement()).toEqual({ conflicts: [], outlookMayBeStale: true });
  const member = await h.t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    await db.insert("memberships", { workspaceId: h.workspaceId, userId, role: "reader", publicId: "reader", ...recordVersion });
    return userId;
  });
  expect(await h.t.withIdentity({ subject: member }).query(anyApi.calendar.checkPlacement,
    { workspaceId: h.workspaceId, startAt, endAt })).toEqual({ conflicts: [] });
  await h.t.run(async ({ db }) => {
    await db.patch(h.connectionId, { grantedScopes: ["Calendars.ReadBasic"] });
    await db.delete((await db.query("integrationSecrets").unique())!._id);
  });
  expect(await placement()).toEqual({ conflicts: [], outlookMayBeStale: true });
});

test("partial Graph coverage survives expiry and failed recovery until the complete replacement commits", async () => {
  const h = await setup();
  const stale = () => h.t.run(({ db }) => outlookMayBeStale(db, h.workspaceId, h.userId, viewWindow));
  await h.graphPage(0, null, { value: [], "@odata.nextLink": nextLink }, { viewWindow });
  expect(await stale()).toBe(true);
  await h.expire(1, { requestCursor: nextLink });
  await expect(h.recover([], { expiredCursor: nextLink })).rejects.toThrow();
  expect(await stale()).toBe(true);
  await h.recover(snapshot(graphEvent), { expiredCursor: nextLink });
  expect(await stale()).toBe(false);
});

test("historical selections do not keep an Outlook warning alive after disconnect or a scope change", async () => {
  const h = await setup();
  const next = { startAt: viewWindow.endAt, endAt: viewWindow.endAt + 1 };
  const stale = (range: typeof next) => h.t.run(({ db }) => outlookMayBeStale(db, h.workspaceId, h.userId, range));
  const calendars = Array.from({ length: 40 }, (_, i) => "calendar-" + i);
  await h.t.run(async ({ db }) => {
    await db.patch(h.connectionId, { scopeIds: calendars });
    for (const calendarId of calendars) await db.insert("syncCheckpoints", {
      ...recordVersion, publicId: calendarId, workspaceId: h.workspaceId, connectionId: h.connectionId,
      stream: "calendar_events:" + calendarId, outlookCoverageOwnerId: h.userId, outlookWindow: viewWindow,
    });
  });
  expect(await stale(viewWindow)).toBe(false);
  expect(await stale(next)).toBe(true);
  const reads = await h.t.query(async ctx => {
    await outlookMayBeStale(ctx.db, h.workspaceId, h.userId, viewWindow);
    return (await ctx.meta.getTransactionMetrics()).databaseQueries.used;
  });
  expect(reads).toBeLessThanOrEqual(5);
  await h.t.run(({ db }) => db.patch(h.connectionId, { scopeIds: ["new-a", calendars[39]] }));
  expect(await stale(next)).toBe(true);
  await h.t.run(({ db }) => db.patch(h.connectionId, { scopeIds: ["new-a", "new-b"] }));
  expect(await stale(next)).toBe(false);
  await h.t.run(({ db }) => db.patch(h.connectionId, { scopeIds: calendars, state: "disconnected" }));
  expect(await stale(next)).toBe(false);
});

test("partial coverage backfill recognizes existing Graph continuations and preserves terminal checkpoints and revisions", async () => {
  const h = await setup();
  const primaryNext = nextLink.replace("/calendars/a/", "/");
  await h.graphPage(0, null, { value: [], "@odata.nextLink": primaryNext }, { viewWindow, primaryCalendarId: "a" });
  const selectedTerminal = deltaLink.replace("/calendars/a/", "/calendars/b/").replace("delta?$deltatoken", "delta()?$deltaToken");
  await h.graphPage(0, null, { value: [], "@odata.deltaLink": selectedTerminal },
    { viewWindow, calendarId: "b" });
  const [a, b] = (await h.state()).checkpoints;
  await h.t.run(async ({ db }) => {
    await db.patch(a._id, { outlookPartialOwnerId: undefined, outlookNextCursorDigests: undefined });
    await db.patch(b._id, { outlookCoverageOwnerId: undefined });
  });
  const migrate = () => h.t.mutation(anyApi.outlookSync.backfillPartialCoverage, { cursor: null });
  expect(await migrate()).toMatchObject({ updated: 2, isDone: true });
  expect((await h.state()).checkpoints).toEqual([{ ...a, outlookNextCursorDigests: undefined }, b]);
  expect(await migrate()).toMatchObject({ updated: 0, isDone: true });
  await expect(h.t.query(anyApi.outlookSync.preparePoll, { workspaceId: h.workspaceId, connectionId: h.connectionId,
    accountId: "owner-account", calendarId: "a", expectedConnectionRevision: 1, expectedCheckpointRevision: 1,
    viewWindow })).rejects.toThrow(/INVALID_OUTLOOK_DELTA_PAGE/);
});

test("a failed first read warns only for this connection's selected Outlook window", async () => {
  const h = await setup();
  await h.t.mutation(anyApi.integrationSync.record, { workspaceId: h.workspaceId, connectionId: h.connectionId,
    expectedConnectionRevision: 1, expectedCheckpointRevision: 0, stream: "calendar_events", scopeId: "a",
    outlookWindow: viewWindow, outcome: { kind: "rate_limited", retryAfterMs: 2_000 } });
  const stale = () => h.t.run(({ db }) => outlookMayBeStale(db, h.workspaceId, h.userId, viewWindow));
  expect(await stale()).toBe(true);
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  expect(await stale()).toBe(true);
  await h.t.run(({ db }) => db.patch(h.connectionId, { scopeIds: ["b"] }));
  expect(await stale()).toBe(false);
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "disconnected", scopeIds: ["a"] }));
  expect(await stale()).toBe(false);
});

test("Graph orders each fractional source version and rolls back conflicting equal-version projections", async () => {
  const h = await setup();
  const fractions = ["1", "12", "123", "1234", "12345", "123456", "1234561", "1234562"];
  for (const [revision, fraction] of fractions.entries()) {
    const event = { ...graphEvent, lastModifiedDateTime: modifiedAt(fraction), subject: fraction };
    expect(await h.delta(revision, event)).toEqual({ applied: 1, checkpointRevision: revision + 1 });
  }
  const current = (await h.state()).events;
  expect(current).toHaveLength(1);
  expect(current[0]).toMatchObject({ title: "1234562", startAt, endAt });
  const revision = fractions.length;
  expect(await h.delta(revision, { ...graphEvent, lastModifiedDateTime: modifiedAt("1234561") }))
    .toEqual({ applied: 0, checkpointRevision: revision + 1 });
  const before = await h.state();
  expect(before.events).toEqual(current);
  expect(before.versions[0]).toMatchObject({ sourceUpdatedAt: Date.parse(modifiedAt("123")), sourceSubmillisecondTicks: 4562 });
  await expect(h.delta(revision + 1, { ...graphEvent, id: "new" },
    { ...graphEvent, lastModifiedDateTime: modifiedAt("1234562"), subject: "conflict" })).rejects.toThrow(/OUTLOOK_SOURCE_VERSION_CONFLICT/);
  expect(await h.state()).toEqual(before);
  expect(await h.delta(revision + 1, { ...graphEvent, lastModifiedDateTime: modifiedAt("124") },
    { ...graphEvent, lastModifiedDateTime: modifiedAt("1240001"), subject: "next millisecond plus a tick" }))
    .toMatchObject({ applied: 2 });
  expect((await h.state()).events[0].title).toBe("next millisecond plus a tick");
});

test("an unversioned Graph removal retains its last source tick until a newer tick restores the event", async () => {
  const h = await setup();
  const latest = { ...graphEvent, lastModifiedDateTime: modifiedAt("100001") };
  await h.delta(0, latest);
  expect(await h.delta(1, { ...graphRemoval, lastModifiedDateTime: modifiedAt("1000009") }))
    .toMatchObject({ applied: 0 });
  expect(await h.delta(2, graphRemoval)).toMatchObject({ applied: 1 });
  expect(await h.delta(3, { ...latest, lastModifiedDateTime: modifiedAt("1000009") },
    { ...latest, lastModifiedDateTime: modifiedAt("1000010") })).toMatchObject({ applied: 0 });
  expect((await h.state()).events).toHaveLength(0);
  expect(await h.delta(4, { ...latest, lastModifiedDateTime: modifiedAt("1000011") })).toMatchObject({ applied: 1 });
  expect((await h.state()).events[0]).toMatchObject({ externalEventId: latest.id, title: latest.subject });
});

test("an earlier tick in a replacement snapshot cannot establish another event's absence", async () => {
  const h = await setup();
  const current = { ...graphEvent, lastModifiedDateTime: modifiedAt("1000002") };
  await h.graphPage(0, null, { value: [current, { ...current, id: "omitted" }], "@odata.deltaLink": deltaLink }, { viewWindow });
  await h.expire();
  const before = await h.state();
  await expect(h.recover(snapshot({ ...current, lastModifiedDateTime: modifiedAt("1000001") })))
    .rejects.toThrow(/OUTLOOK_SOURCE_VERSION_CONFLICT/);
  expect(await h.state()).toEqual(before);
  const newer = { ...current, lastModifiedDateTime: modifiedAt("1000003"), subject: "updated" };
  expect(await h.recover(snapshot(newer))).toEqual({ applied: 2, checkpointRevision: 3 });
  const visible = (await h.state()).events.filter(event => event.deletedAt === undefined);
  expect(visible).toHaveLength(1);
  expect(visible[0]).toMatchObject({ externalEventId: current.id, title: "updated" });
});

test("error envelopes and repeating skip links roll back; a terminal delta keepalive can repeat", async () => {
  const h = await setup();
  await expect(h.graphPage(0, null, { error: { code: "failed" }, value: [], "@odata.deltaLink": deltaLink })).rejects.toThrow();
  await h.graphPage(0, null, { value: [], "@odata.nextLink": nextLink });
  await expect(h.graphPage(1, nextLink, { value: [], "@odata.nextLink": nextLink })).rejects.toThrow();
  const next2 = nextLink + "2";
  await h.graphPage(1, nextLink, { value: [], "@odata.nextLink": next2 });
  const before = await h.state();
  await expect(h.graphPage(2, next2, { value: [graphEvent], "@odata.nextLink": nextLink })).rejects.toThrow();
  expect(await h.state()).toEqual(before);
  await h.graphPage(2, next2, { value: [], "@odata.deltaLink": deltaLink });
  await h.graphPage(3, deltaLink, { value: [], "@odata.deltaLink": deltaLink });
});

test("a replacement commits the complete selected view, retains other calendars and half-open boundaries, and allows exact-version reappearance", async () => {
  const h = await setup("busy_only");
  await h.page(0, [timed], { calendarId: "b" });
  await h.graphPage(0, null, { value: [graphEvent], "@odata.deltaLink": deltaLink }, { viewWindow });
  await h.page(1, [{ ...timed, externalEventId: "outside", startAt: endAt, endAt: endAt + 1 }], { nextCursor: deltaLink });
  await h.t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId: h.workspaceId,
      userId: h.userId, publicId: "second", provider: "outlook", accountId: "second-account", scopeIds: ["a"], state: "paused" });
    await db.insert("calendarEvents", { ...recordVersion, workspaceId: h.workspaceId, connectionId, publicId: "legacy",
      externalEventId: graphEvent.id, startAt, endAt, ...overlapFields(viewWindow), provider: "outlook", timezone: "UTC",
      localDate: "2028-03-12", allDay: false, availability: "busy", lastSeenAt: 1 });
  });
  const initial = await h.state();
  const existing = initial.events.find(x => initial.versions.find(m => m.eventId === x._id)?.calendarId === "a" &&
    x.externalEventId === graphEvent.id)!;
  const untouched = initial.events.filter(x => x._id !== existing._id);
  await h.expire(2);
  const pages = [{ requestCursor: null, graphPage: { value: [{ ...graphEvent, id: "fresh" }], "@odata.nextLink": nextLink } },
    { requestCursor: nextLink, graphPage: { value: [], "@odata.deltaLink": replacementLink } }];
  expect(await h.recover(pages, { expectedCheckpointRevision: 3 })).toEqual({ checkpointRevision: 4, applied: 2 });
  const recovered = await h.state();
  const visible = recovered.events.filter(x => x.deletedAt === undefined);
  expect(visible).toEqual(expect.arrayContaining(untouched));
  expect(visible.map(x => x.externalEventId).sort()).toEqual(["fresh", "instance-one", "instance-one", "outside"]);
  expect(JSON.stringify(recovered)).not.toContain("synthetic-private");
  await expect(h.recover(pages, { expectedCheckpointRevision: 3 })).rejects.toThrow();
  expect(await h.state()).toEqual(recovered);
  await h.graphPage(4, replacementLink, { value: [graphEvent], "@odata.deltaLink": replacementLink });
  const restored = (await h.state()).events.find(x => x.publicId === existing.publicId);
  expect(restored).toMatchObject({ externalEventId: existing.externalEventId, startAt, endAt });
  expect(restored?.deletedAt).toBeUndefined();
});

test("an expired view stays intact through incomplete, cross-calendar, oversized, stale, or ambiguous replacement snapshots", async () => {
  const h = await setup();
  await h.graphPage(0, null, { value: [graphEvent, { ...graphEvent, id: "absent" }], "@odata.deltaLink": deltaLink }, { viewWindow });
  await expect(h.recover(snapshot(), { expectedCheckpointRevision: 1 })).rejects.toThrow();
  await h.expire();
  const before = await h.state();
  const first = { requestCursor: null, graphPage: { value: [], "@odata.nextLink": nextLink } };
  const last = { requestCursor: nextLink, graphPage: { value: [], "@odata.deltaLink": replacementLink } };
  for (const pages of [[], [first], [last], [first, { ...last, requestCursor: deltaLink }],
    [first, { ...first, requestCursor: nextLink }, last], [...snapshot(), last],
    snapshot(graphEvent, graphEvent), snapshot(graphRemoval), snapshot({ ...graphEvent, type: "seriesMaster" }),
    snapshot({ ...graphEvent, lastModifiedDateTime: "2028-03-09T00:00:00Z" }), snapshot({ ...graphEvent, showAs: "free" }),
    snapshot({ ...graphEvent, start: graphEvent.end, end: { ...graphEvent.end, dateTime: "2028-03-12T08:00:00" } }),
    [{ ...first, graphPage: { value: [], "@odata.deltaLink": replacementLink.replace("/calendars/a/", "/calendars/b/") } }],
    [{ ...first, graphPage: { value: [], "@odata.deltaLink": deltaLink } }], snapshot(...Array(51).fill(graphEvent)),
    [first, first, first, first, last]]) {
    await expect(h.recover(pages)).rejects.toThrow();
    expect(await h.state()).toEqual(before);
  }
  for (const overrides of [{ expectedCheckpointRevision: 1 }, { calendarId: "b" }, { accountId: "other" },
    { expiredCursor: replacementLink }, { viewWindow: { ...viewWindow, startAt: startAt - 1 } }]) {
    await expect(h.recover(snapshot(), overrides)).rejects.toThrow();
    expect(await h.state()).toEqual(before);
  }
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  await expect(h.recover(snapshot())).rejects.toThrow();
  expect(await h.state()).toEqual(before);
});

test("replacement cannot infer absence for an unbound window, an unmapped row, or an interval straddling its boundary", async () => {
  const legacy = await setup();
  await legacy.graphPage(0, null, { value: [graphEvent], "@odata.deltaLink": deltaLink });
  await legacy.expire(1, { outlookWindow: undefined });
  const unbound = await legacy.state();
  await expect(legacy.recover(snapshot())).rejects.toThrow();
  expect(await legacy.state()).toEqual(unbound);
  for (const unmapped of [true, false]) {
    const h = await setup();
    await h.graphPage(0, null, { value: [{ ...graphEvent, start: { ...graphEvent.start, dateTime: "2028-03-12T06:00:00" } }],
      "@odata.deltaLink": deltaLink }, { viewWindow });
    await h.expire();
    if (unmapped) {
      const [marker] = (await h.state()).versions;
      await h.t.run(({ db }) => db.delete(marker._id));
    }
    const before = await h.state();
    await expect(h.recover(snapshot())).rejects.toThrow();
    expect(await h.state()).toEqual(before);
  }
});

test("a sparse replacement can inspect its interval despite a long history in the same calendar", async () => {
  const h = await setup();
  await h.graphPage(0, null, { value: [graphEvent], "@odata.deltaLink": deltaLink }, { viewWindow });
  await h.expire();
  const history = { startAt: startAt - 86_400_000, endAt: endAt - 86_400_000 };
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 513; i++) {
      const externalEventId = "history-" + i;
      const fields = { workspaceId: h.workspaceId, connectionId: h.connectionId, externalEventId };
      const marker = await db.insert("outlookEventVersions", { ...fields, calendarId: "a", sourceUpdatedAt: 1 });
      const eventId = await db.insert("calendarEvents", { ...recordVersion, ...fields, ...history, ...overlapFields(history),
        publicId: marker, provider: "outlook", timezone: "UTC", localDate: "2028-03-11", allDay: false,
        availability: "busy", lastSeenAt: 1 });
      await db.patch(marker, { eventId });
    }
  });
  expect(await h.recover(snapshot())).toEqual({ checkpointRevision: 3, applied: 1 });
  const state = await h.state();
  expect(state.events.filter(row => row.deletedAt === undefined)).toHaveLength(513);
  expect(state.versions).toHaveLength(514);
});

test("an interval exceeding the planner's overlap inspection budget keeps its old view and expired checkpoint", async () => {
  const h = await setup();
  await h.graphPage(0, null, { value: [graphEvent], "@odata.deltaLink": deltaLink }, { viewWindow });
  await h.expire();
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 1024; i++) {
      await db.insert("calendarEvents", { ...recordVersion, workspaceId: h.workspaceId, connectionId: h.connectionId,
        publicId: "overlap-" + i, externalEventId: "overlap-" + i, provider: "outlook", ...viewWindow,
        ...overlapFields(viewWindow), timezone: "UTC", localDate: "2028-03-12", allDay: false, availability: "busy", lastSeenAt: 1 });
    }
  });
  const before = await h.state();
  await expect(h.recover(snapshot())).rejects.toThrow(/CALENDAR_RANGE_LIMIT/);
  expect(await h.state()).toEqual(before);
});

test("Graph pages redact busy-only rows, resume exact opaque links, and apply an unversioned removal once", async () => {
  const h = await setup("busy_only");
  const first = { value: [graphEvent], "@odata.nextLink": nextLink };
  expect(await h.graphPage(0, null, first)).toEqual({ applied: 1, checkpointRevision: 1 });
  const added = await h.state();
  expect(added.events[0]).toMatchObject({ startAt, endAt, timezone: "UTC", availability: "out_of_office" });
  expect(added.events[0].title).toBeUndefined();
  expect(JSON.stringify(added)).not.toContain("synthetic-private");
  expect(added.checkpoints[0].cursor).toBe(nextLink);
  await expect(h.graphPage(0, null, first)).rejects.toThrow();
  const { subject, bodyPreview, attendees, ...redactedEvent } = graphEvent;
  const last = { value: [redactedEvent], "@odata.deltaLink": deltaLink };
  await expect(h.graphPage(1, deltaLink, last)).rejects.toThrow();
  expect(await h.state()).toEqual(added);
  expect(await h.graphPage(1, nextLink, last)).toEqual({ applied: 0, checkpointRevision: 2 });
  expect((await h.state()).events).toEqual(added.events);
  const nextRound = { value: [graphRemoval], "@odata.deltaLink": deltaPath + "?$deltatoken=round2" };
  expect(await h.graphPage(2, deltaLink, nextRound)).toEqual({ applied: 1, checkpointRevision: 3 });
  const deleted = await h.state();
  expect(deleted.events).toHaveLength(0);
  expect(deleted.versions[0].sourceUpdatedAt).toBe(Date.parse(graphEvent.lastModifiedDateTime));
  expect(deleted.checkpoints[0].cursor).toBe(nextRound["@odata.deltaLink"]);
  await expect(h.graphPage(2, deltaLink, nextRound)).rejects.toThrow();
  expect(await h.state()).toEqual(deleted);
  const repeated = { value: [graphRemoval, graphRemoval], "@odata.deltaLink": deltaPath + "?$deltatoken=round3" };
  expect(await h.graphPage(3, nextRound["@odata.deltaLink"], repeated))
    .toEqual({ applied: 0, checkpointRevision: 4 });
  expect(await h.graphPage(4, repeated["@odata.deltaLink"], { ...last, "@odata.deltaLink": deltaPath + "?$deltatoken=round4" }))
    .toEqual({ applied: 0, checkpointRevision: 5 });
  expect((await h.state()).events).toHaveLength(0);
});

test("Graph pages use connection consent and roll back ambiguous or unsupported changes and continuation links", async () => {
  const h = await setup();
  const first = { value: [graphEvent], "@odata.deltaLink": deltaLink };
  const untouched = await h.state();
  for (const overrides of [{ accountId: "other" }, { calendarId: "unselected" }, { expectedConnectionRevision: 0 }]) {
    await expect(h.graphPage(0, null, first, overrides)).rejects.toThrow();
  }
  for (const invalid of [
    { value: [] }, { ...first, "@odata.nextLink": nextLink },
    { ...first, "@odata.deltaLink": deltaLink.replace("microsoft.com", "invalid.example") },
    { ...first, "@odata.deltaLink": deltaLink.replace("/calendars/a/", "/calendars/b/") },
    { ...first, value: Array(51).fill(graphEvent) },
    { ...first, value: [graphEvent, { ...graphRemoval, id: "unseen" }] },
    { ...first, value: [graphEvent, graphRemoval] },
    { ...first, value: [{ ...graphEvent, type: "seriesMaster" }] },
    { ...first, value: [{ ...graphEvent, lastModifiedDateTime: modifiedAt("10000010") }] },
    { ...first, value: [{ ...graphEvent, start: { ...graphEvent.start, dateTime: "2028-03-12T06:30:00.0000001" } }] },
    { ...first, value: [{ ...graphEvent, end: { ...graphEvent.end, dateTime: "2028-03-12T07:30:00.0000001" } }] },
    { ...first, value: [{ ...graphEvent, start: { ...graphEvent.start, timeZone: "Eastern Standard Time" } }] },
  ]) {
    await expect(h.graphPage(0, null, invalid)).rejects.toThrow();
    expect(await h.state()).toEqual(untouched);
  }
  await h.graphPage(0, null, first);
  const state = await h.state();
  expect(state.events[0]).toMatchObject({ title: "synthetic-private", seriesId: "series" });
  expect(state.events[0]).not.toHaveProperty("attendees");
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  await expect(h.graphPage(1, deltaLink, { ...first, value: [graphRemoval] })).rejects.toThrow();
  expect(await h.state()).toEqual(state);
});

test("Graph timed meetings resolve source-local endpoints independently across a clock change", async () => {
  const h = await setup("busy_only");
  const local = (dateTime: string, timeZone: string) => ({ dateTime, timeZone });
  const zoned = { ...graphEvent, start: local("2028-03-12T01:30:15.1230000", "Eastern Standard Time"),
    end: local("2028-03-12T03:30:20.042", "America/New_York") };
  const travel = { ...graphEvent, id: "cross-zone", start: local("2028-03-12T04:15:00", "India Standard Time"),
    end: local("2028-03-11T18:30:00", "Eastern Standard Time") };
  await h.delta(0, zoned, travel);
  const { events } = await h.state();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ externalEventId: zoned.id, timezone, localDate: "2028-03-12",
      startAt: Date.parse("2028-03-12T06:30:15.123Z"), endAt: Date.parse("2028-03-12T07:30:20.042Z") }),
    expect.objectContaining({ externalEventId: travel.id, localDate: "2028-03-12",
      startAt: Date.parse("2028-03-11T22:45Z"), endAt: Date.parse("2028-03-11T23:30Z") }),
  ]));
  expect(events.every(event => event.title === undefined)).toBe(true);
});

test.each([
  ["gap", "2028-03-12T02:01:00", "2028-03-12T04:00:00", "Eastern Standard Time"],
  ["fold", "2028-11-05T00:30:00", "2028-11-05T01:05:37.200", "America/New_York"],
  ["half-hour fold", "2028-04-02T01:45:00", "2028-04-02T03:00:00", "Lord Howe Standard Time"],
])("Graph timed meetings with a %s retain the last complete page", async (_case, from, to, zone) => {
  const h = await setup();
  await h.delta(0, graphEvent);
  const before = await h.state();
  const event = { ...graphEvent, id: "unresolved", start: { dateTime: from, timeZone: zone }, end: { dateTime: to, timeZone: zone } };
  await expect(h.delta(1, { ...graphEvent, id: "otherwise-valid" }, event)).rejects.toThrow();
  expect(await h.state()).toEqual(before);
});

test("Graph all-day exceptions use exclusive local dates and versioned cancellations clear their own occurrence", async () => {
  const h = await setup();
  const event = { ...graphEvent, type: "exception", isAllDay: true, showAs: "free",
    start: { dateTime: "2028-03-12T00:00:00.0000000", timeZone: timezone },
    end: { dateTime: "2028-03-13T00:00:00.0000000", timeZone: timezone } };
  await h.graphPage(0, null, { value: [event, { ...event, id: "other" }], "@odata.nextLink": nextLink });
  const before = await h.state();
  expect(before.events[0]).toMatchObject({ allDay: true, localDate: "2028-03-12", endLocalDate: "2028-03-13",
    startAt: Date.parse("2028-03-12T05:00Z"), endAt: Date.parse("2028-03-13T04:00Z"), availability: "free" });
  await h.graphPage(1, nextLink, { value: [{ id: event.id, isCancelled: true,
    lastModifiedDateTime: event.lastModifiedDateTime }], "@odata.deltaLink": deltaLink });
  expect((await h.state()).events.map(row => row.externalEventId)).toEqual(["other"]);
});

test.each([
  ["Eastern Standard Time", "America/New_York", "2028-11-05", "2028-11-06", "2028-11-05T04:00Z", "2028-11-06T05:00Z"],
  ["Lord Howe Standard Time", "Australia/Lord_Howe", "2028-10-01", "2028-10-02", "2028-09-30T13:30Z", "2028-10-01T13:00Z"],
])("Graph all-day events in %s retain both local midnights", async (zone, mapped, from, to, firstInstant, lastInstant) => {
  const h = await setup("busy_only");
  const event = { ...graphEvent, isAllDay: true, start: { dateTime: from + "T00:00:00", timeZone: zone },
    end: { dateTime: to + "T00:00:00", timeZone: zone } };
  const page = { value: [event], "@odata.deltaLink": deltaLink };
  await h.graphPage(0, null, page);
  const state = await h.state();
  expect(state.events).toHaveLength(1);
  expect(state.events[0]).toMatchObject({ timezone: mapped, allDay: true, localDate: from, endLocalDate: to,
    startAt: Date.parse(firstInstant), endAt: Date.parse(lastInstant) });
  expect(state.events[0].title).toBeUndefined();
  const unknown = { ...event, start: { ...event.start, timeZone: "Unknown Standard Time" },
    end: { ...event.end, timeZone: "Unknown Standard Time" } };
  await expect(h.graphPage(1, deltaLink, { value: [unknown], "@odata.deltaLink": deltaLink + "2" })).rejects.toThrow();
  expect(await h.state()).toEqual(state);
});

test("primary-calendar links require the trusted account's resolved primary calendar to match the selected calendar", async () => {
  const h = await setup("busy_only");
  const primary = "https://graph.microsoft.com/v1.0/me/calendarview/delta/";
  const first = { value: [graphEvent], "@odata.nextLink": primary + "?%24skiptoken=page%2B1" };
  const last = { value: [], "@odata.deltaLink": primary.replace("delta/", "delta()") + "?%24deltaToken=round%3D1" };
  await expect(h.graphPage(0, null, first)).rejects.toThrow();
  await expect(h.graphPage(0, null, first, { primaryCalendarId: "b" })).rejects.toThrow();
  expect((await h.state()).checkpoints).toHaveLength(0);
  await h.graphPage(0, null, first, { primaryCalendarId: "a" });
  await expect(h.graphPage(1, first["@odata.nextLink"], last, { primaryCalendarId: "b" })).rejects.toThrow();
  await h.graphPage(1, first["@odata.nextLink"], last, { primaryCalendarId: "a" });
  expect((await h.state()).checkpoints[0].cursor).toBe(last["@odata.deltaLink"]);
});

test("all-day events span exclusive local midnights across DST, with independent expanded occurrences", async () => {
  const h = await setup();
  const allDay = { kind: "all_day", externalEventId: "instance-one", sourceUpdatedAt: 10, seriesId: "series",
    timezone, startDate: "2028-03-12", endDate: "2028-03-13", availability: "free", title: "Synthetic title" };
  await h.page(0, [allDay, { ...allDay, externalEventId: "instance-two", startDate: "2028-11-05", endDate: "2028-11-06" }]);
  const { events } = await h.state();
  const spring = events.find(row => row.externalEventId === "instance-one")!;
  const fall = events.find(row => row.externalEventId === "instance-two")!;
  expect(spring).toMatchObject({ localDate: allDay.startDate, endLocalDate: allDay.endDate, timezone, allDay: true,
    title: allDay.title, availability: "free", seriesId: "series", startAt: Date.parse("2028-03-12T05:00Z"),
    endAt: Date.parse("2028-03-13T04:00Z"), overlapPivot: expect.any(String) });
  expect(fall.endAt - fall.startAt).toBe(25 * 3_600_000);
  expect(spring.publicId).not.toBe(fall.publicId);
  const lookup = (at: number) => h.t.run(({ db }) => eventsInRange(db, h.workspaceId, h.userId, { startAt: at, endAt: at + 1 }));
  expect(await lookup(spring.endAt - 1)).toHaveLength(1);
  expect(await lookup(spring.endAt)).toHaveLength(0);
});

test("source versions resist stale pages and cancellations win ties, isolated by selected calendar", async () => {
  const h = await setup();
  await h.page(0, [timed, timed]);
  const first = (await h.state()).events[0];
  await h.page(0, [timed], { calendarId: "b" });
  await h.page(1, [{ ...removed, sourceUpdatedAt: 99 }, timed]);
  expect((await h.state()).events.find(row => row.publicId === first.publicId)).toEqual(first);
  await expect(h.page(2, [{ ...timed, title: "conflicting same version" }])).rejects.toThrow(/CONFLICT/);
  await h.page(2, [removed, timed, { ...removed, externalEventId: "never-seen" }]);
  await h.page(3, [{ ...timed, externalEventId: "never-seen", sourceUpdatedAt: 99 }]);
  const canceled = await h.state();
  expect(canceled.events).toHaveLength(1);
  expect(canceled.events[0].publicId).not.toEqual(first.publicId);
  expect(canceled.versions).toHaveLength(3);
  await h.page(4, [{ ...timed, sourceUpdatedAt: 101, title: "rescheduled" }]);
  expect((await h.state()).events.find(row => row.publicId === first.publicId)?.title).toBe("rescheduled");
});

test("wrong account, unselected calendar, bad pages and stale checkpoints leave both cursor and rows intact", async () => {
  const h = await setup("busy_only");
  const untouched = await h.state();
  for (const overrides of [{ accountId: "different" }, { calendarId: "unselected" }, { expectedConnectionRevision: 0 }]) {
    await expect(h.page(0, [timed], overrides)).rejects.toThrow();
  }
  for (const invalid of [{ ...timed, title: "private" }, { ...timed, attendees: ["person"] }, { ...timed, endAt: startAt },
    ...[-1, 10000, 0.5].map(sourceSubmillisecondTicks => ({ ...timed, sourceSubmillisecondTicks })),
    { ...timed, timezone: "Nonexistent/Zone" }, { ...timed, externalEventId: "" }]) {
    await expect(h.page(0, [{ ...timed, externalEventId: "first" }, invalid])).rejects.toThrow();
  }
  expect(await h.state()).toEqual(untouched);
  await h.page(0, [timed]);
  const committed = await h.state();
  expect(committed.events[0].title).toBeUndefined();
  await expect(h.page(0, [removed])).rejects.toThrow(/REVISION_CONFLICT/);
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  await expect(h.page(1, [removed])).rejects.toThrow();
  expect(await h.state()).toEqual(committed);
});

test("page bounds, exclusive-date validation, and ambiguous legacy cache rows fail closed", async () => {
  const h = await setup();
  await expect(h.page(0, Array.from({ length: 51 }, () => timed))).rejects.toThrow(/OUTLOOK_PAGE_LIMIT/);
  const allDay = { kind: "all_day", externalEventId: "all-day", sourceUpdatedAt: 101, availability: "busy", timezone,
    startDate: "2028-03-12", endDate: "2028-03-12" };
  await expect(h.page(0, [allDay])).rejects.toThrow();
  await expect(h.page(0, [{ ...allDay, startDate: "2028-02-30" }])).rejects.toThrow();
  await h.t.run(({ db }) => db.insert("calendarEvents", { ...recordVersion, provider: "outlook", workspaceId: h.workspaceId,
    connectionId: h.connectionId, publicId: "older-id-without-a-calendar", externalEventId: timed.externalEventId,
    startAt, endAt, timezone, localDate: "2028-03-12", allDay: false, availability: "busy", lastSeenAt: 1 }));
  const before = await h.state();
  expect(before.checkpoints).toHaveLength(0);
  await expect(h.page(0, [timed])).rejects.toThrow(/OUTLOOK_CACHE_RECONCILIATION_REQUIRED/);
  expect(await h.state()).toEqual(before);
});

test("mismatched and dangling cache pointers reject both projection writes and checkpoint progress", async () => {
  const h = await setup();
  await h.page(0, [timed]);
  await h.page(0, [timed], { calendarId: "b" });
  const { versions } = await h.state();
  const a = versions.find(row => row.calendarId === "a")!, b = versions.find(row => row.calendarId === "b")!;
  await h.t.run(({ db }) => db.patch(a._id, { eventId: b.eventId }));
  const swapped = await h.state();
  await expect(h.page(1, [removed])).rejects.toThrow();
  expect(await h.state()).toEqual(swapped);
  await h.t.run(({ db }) => db.delete(b.eventId!));
  const dangling = await h.state();
  await expect(h.page(1, [removed], { calendarId: "b" })).rejects.toThrow();
  expect(await h.state()).toEqual(dangling);
});

test("busy, moved, free and canceled meetings update saved plan conflicts without altering locked blocks", async () => {
  const h = await setup("busy_only");
  const date = "2028-03-12";
  const blockId = await h.t.run(async ({ db }) => {
    const scope = { ...recordVersion, workspaceId: h.workspaceId, timezone, localDate: date };
    const planId = await db.insert("dayPlans", { ...scope, publicId: "day", focusTaskIds: [], source: "manual" });
    return db.insert("timeBlocks", { ...scope, publicId: "block", planId, title: "Focus", origin: "manual", locked: true,
      startAt, endAt, ...overlapFields({ startAt, endAt }) });
  });
  const plan = () => h.t.run(({ db }) => visibleDayPlan(db, h.workspaceId, h.userId, date));
  await h.page(0, [timed]);
  expect((await plan())?.needsReplan).toBe(true);
  await h.page(1, [{ ...timed, sourceUpdatedAt: 101, availability: "free" }]);
  expect((await plan())?.needsReplan).toBe(false);
  await h.page(2, [{ ...timed, sourceUpdatedAt: 102, startAt: endAt, endAt: endAt + 60_000 }]);
  expect((await plan())?.needsReplan).toBe(false);
  await h.page(3, [{ ...timed, sourceUpdatedAt: 103 }]);
  expect((await plan())?.needsReplan).toBe(true);
  await h.page(4, [{ ...removed, sourceUpdatedAt: 103 }]);
  expect((await plan())?.needsReplan).toBe(false);
  expect(await h.t.run(({ db }) => db.get(blockId))).toMatchObject({ startAt, endAt, revision: 1, locked: true });
});
