import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { parseFeed } from "../convex/model/calendarFeedParse";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const address = "https://calendar.google.com/calendar/ical/will%40gmail.com/private-0123456789abcdef0123456789abcdef/basic.ics";
const api = anyApi.calendarFeed;
const minute = 60_000;

function calendar(events: string[]) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:Will Personal", "X-WR-TIMEZONE:America/Chicago", ...events, "END:VCALENDAR", ""].join("\r\n");
}
function event(uid: string, start: string, end: string, summary: string, extra: string[] = []) {
  return ["BEGIN:VEVENT", "DTSTART:" + start, "DTEND:" + end, "UID:" + uid, "SUMMARY:" + summary, ...extra, "END:VEVENT"].join("\r\n");
}

const served = vi.hoisted(() => ({ text: "", status: 200, location: "", requests: [] as string[] }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-04T18:00:00Z"));
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  served.requests = [];
  served.status = 200;
  served.location = "";
  served.text = calendar([
    event("dentist@google.com", "20261207T150000Z", "20261207T160000Z", "Dentist"),
    event("standup@google.com", "20261207T150000Z", "20261207T153000Z", "Stand up", ["RRULE:FREQ=DAILY;COUNT=3"]),
  ]);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    served.requests.push(String(url));
    return new Response(served.status === 200 ? served.text : null, { status: served.status,
      headers: { "content-type": "text/calendar", ...(served.location && { location: served.location }) } });
  }));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/calendarFeed.ts": () => import("../convex/calendarFeed"),
    "../convex/calendarFeedSync.ts": () => import("../convex/calendarFeedSync"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/calendar.ts": () => import("../convex/calendar"),
  } });
  const h = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const readerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    await db.insert("memberships", { ...recordVersion, publicId: "reader", workspaceId, userId: readerId, role: "reader" });
    return { userId, readerId, workspaceId };
  });
  const owner = t.withIdentity({ subject: h.userId });
  const reader = t.withIdentity({ subject: h.readerId });
  const connect = (url = address, as = owner) => as.action(api.connect, { workspaceId: h.workspaceId, operationId: crypto.randomUUID(), url });
  const status = () => owner.query(api.status, { workspaceId: h.workspaceId });
  const events = () => t.run(async ({ db }) => (await db.query("calendarEvents").collect())
    .sort((a, b) => a.startAt - b.startAt));
  const live = async () => (await events()).filter(row => row.deletedAt === undefined);
  /** Moves the clock on and runs every scheduled read that is then due. */
  const run = async (ms = 0) => { vi.advanceTimersByTime(ms + 1); await t.finishInProgressScheduledFunctions(); };
  return { ...h, t, owner, reader, connect, status, events, live, run };
}

test("connecting a Google Calendar link reads it at once and stores its events", async () => {
  const h = await setup();
  expect(await h.connect("  " + address.replace("https://", "webcal://") + " ")).toEqual({ publicId: expect.any(String), name: "Will Personal" });
  await h.run();
  const rows = await h.live();
  expect(rows.map(row => [row.title, new Date(row.startAt).toISOString(), row.provider, row.availability])).toEqual([
    ["Dentist", "2026-12-07T15:00:00.000Z", "ical", "busy"],
    ["Stand up", "2026-12-07T15:00:00.000Z", "ical", "busy"],
    ["Stand up", "2026-12-08T15:00:00.000Z", "ical", "busy"],
    ["Stand up", "2026-12-09T15:00:00.000Z", "ical", "busy"],
  ].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0])));
  const [feed] = await h.status();
  expect(feed).toMatchObject({ state: "active", label: "Will Personal", eventCount: 4, lastError: null, truncated: false });
  expect(Math.round((feed.nextAt - Date.now()) / minute)).toBe(15);
  // The address is sealed: it is not in the status, the connection row or the events.
  expect(JSON.stringify(feed)).not.toContain("private-");
  const stored = await h.t.run(async ({ db }) => JSON.stringify([await db.query("integrationConnections").collect(), await db.query("calendarEvents").collect()]));
  expect(stored).not.toContain("private-0123");
  expect(served.requests.every(url => url === address)).toBe(true);
  expect((await h.owner.query(anyApi.connections.list, { workspaceId: h.workspaceId, paginationOpts: { cursor: null, numItems: 10 } }))
    .page.map((row: { feed?: string }) => row.feed)).toEqual(["google"]);
});

const outlookAddress = "https://outlook.office365.com/owa/calendar/0f1e2d3c4b5a69788796a5b4c3d2e1f0@example.com/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678901234567/calendar.ics";

test("an Outlook published calendar connects the same way and is labelled as Outlook", async () => {
  const h = await setup();
  served.text = served.text.replace("X-WR-CALNAME:Will Personal", "X-WR-CALNAME:Calendar");
  expect(await h.connect(outlookAddress)).toEqual({ publicId: expect.any(String), name: "Outlook calendar" });
  await h.run();
  expect((await h.live()).map(row => row.title)).toEqual(["Dentist", "Stand up", "Stand up", "Stand up"]);
  expect(await h.status()).toEqual([expect.objectContaining({ label: "Outlook calendar", source: "outlook", eventCount: 4 })]);
  const list = await h.owner.query(anyApi.connections.list, { workspaceId: h.workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(list.page.map((row: { provider: string; feed?: string }) => [row.provider, row.feed])).toEqual([["ical", "outlook"]]);
  const day = await h.owner.query(anyApi.calendar.list, { workspaceId: h.workspaceId, localDate: "2026-12-07", view: "day", timezone: "America/Chicago" });
  expect(day.events.map((event: { feed?: string }) => event.feed)).toEqual(["outlook", "outlook"]);
  // A Google calendar beside it stays its own connection.
  served.text = served.text.replace("X-WR-CALNAME:Calendar", "X-WR-CALNAME:Will Personal");
  await h.connect();
  expect((await h.status()).map((row: { source: string }) => row.source).sort()).toEqual(["google", "outlook"]);
});

test("Outlook's error-page redirect for an unpublished calendar reads as not found", async () => {
  const h = await setup();
  served.status = 302;
  served.location = "/owa/auth/errorFE.aspx?httpCode=404";
  await expect(h.connect(outlookAddress)).rejects.toThrow(/CALENDAR_FEED_NOT_FOUND/);
  served.location = "https://elsewhere.example/";
  await expect(h.connect(outlookAddress)).rejects.toThrow(/CALENDAR_FEED_UNREACHABLE/);
  expect(await h.status()).toEqual([]);
});

test("each read updates moved events, adds new ones, removes deleted ones and leaves the rest untouched", async () => {
  const h = await setup();
  await h.connect();
  await h.run();
  const before = await h.live();
  served.text = calendar([
    event("dentist@google.com", "20261207T170000Z", "20261207T180000Z", "Dentist"),
    event("standup@google.com", "20261207T150000Z", "20261207T153000Z", "Stand up", ["RRULE:FREQ=DAILY;COUNT=3"]),
    event("lunch@google.com", "20261210T180000Z", "20261210T190000Z", "Lunch", ["TRANSP:TRANSPARENT"]),
  ].filter(text => !text.includes("XXX")));
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  const after = await h.live();
  expect(after.map(row => row.title)).toEqual(["Stand up", "Dentist", "Stand up", "Stand up", "Lunch"]);
  const standups = (rows: typeof before) => rows.filter(row => row.title === "Stand up").map(row => [row._id, row.revision]);
  expect(standups(after)).toEqual(standups(before));
  expect(after.find(row => row.title === "Dentist")).toMatchObject({ startAt: Date.parse("2026-12-07T17:00:00Z"), revision: 2 });
  expect(after.find(row => row.title === "Lunch")).toMatchObject({ availability: "free" });

  served.text = calendar([event("lunch@google.com", "20261210T180000Z", "20261210T190000Z", "Lunch")]);
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  expect((await h.live()).map(row => [row.title, row.availability])).toEqual([["Lunch", "busy"]]);
  expect((await h.events()).filter(row => row.deletedAt !== undefined)).toHaveLength(4);
});

test("an identical feed skips the event store and a changed feed reconciles affected events", async () => {
  const h = await setup();
  await h.connect();
  await h.run();
  const checkpoint = () => h.t.run(async ({ db }) => (await db.query("syncCheckpoints").collect())[0].icalFeed);
  expect((await checkpoint())?.appliedHash).toMatch(/^[\w-]{43}$/);
  // Edit a stored row behind the feed's back: an identical read must not even look at it.
  const dentist = (await h.live()).find(row => row.title === "Dentist")!;
  await h.t.run(db => db.db.patch(dentist._id, { title: "Edited" }));
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  expect((await h.live()).find(row => row._id === dentist._id)).toMatchObject({ title: "Edited", revision: 1 });
  expect(await checkpoint()).toMatchObject({ failures: 0, eventCount: 4 });

  served.text = calendar([event("dentist@google.com", "20261207T150000Z", "20261207T160000Z", "Dentist moved")]);
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  expect((await h.live()).map(row => row.title)).toEqual(["Dentist moved"]);
});

test("one meeting change reads one ID range, even after upgrading an older calendar", async () => {
  const h = await setup();
  const meetings = Array.from({ length: 200 }, (_, i) =>
    event("meeting-" + i, "20261207T150000Z", "20261207T160000Z", "Appointment " + i));
  served.text = calendar(meetings);
  await h.connect();
  await h.run();
  const before = await h.live();
  expect(before).toHaveLength(200);
  const original = before.find(row => row.title === "Appointment 0")!;
  const siblings = before.filter(row => row.externalEventId[5] === original.externalEventId[5]);
  const window = { startAt: Date.parse("2026-12-01T00:00Z"), endAt: Date.parse("2026-12-31T00:00Z") };
  const checkpoint = await h.t.run(async ({ db }) => (await db.query("syncCheckpoints").collect())[0]);
  const apply = async (contentHash: string) => {
    const { instances } = (await parseFeed(calendar(meetings), window))!;
    return h.t.mutation(async ctx => {
      const { written } = await ctx.runMutation(api.apply, { checkpointId: checkpoint._id,
        connectionRevision: checkpoint.icalFeed!.connectionRevision, window, instances, contentHash, truncated: false });
      const { documentsRead, bytesRead, bytesWritten } = await ctx.meta.getTransactionMetrics();
      return { written, reads: documentsRead.used, bytes: bytesRead.used + bytesWritten.used };
    });
  };

  // Pre-upgrade checkpoints have only a whole-feed digest. The first change must reconcile all rows.
  await h.t.run(({ db }) => db.patch(checkpoint._id, { icalFeed: { ...checkpoint.icalFeed!, bucketHashes: undefined } }));
  meetings[0] = event("meeting-0", "20261207T170000Z", "20261207T180000Z", "Moved");
  const full = await apply("first");
  expect(full.written).toBe(1);
  expect(full.reads).toBeGreaterThanOrEqual(200);
  meetings[0] = event("meeting-0", "20261207T180000Z", "20261207T190000Z", "Moved again");
  const single = await apply("second");
  const same = await apply("second");
  expect(single.written).toBe(1);
  expect(full.reads - single.reads).toBe(before.length - siblings.length);
  expect(single.bytes).toBeLessThan(full.bytes / 4);
  expect(same.written).toBe(0);
  expect(same.reads).toBeLessThan(10);
  expect((await h.live()).find(row => row._id === original._id)).toMatchObject({ title: "Moved again", revision: 3 });

  meetings.reverse();
  expect((await apply("reordered")).reads).toBe(same.reads);
  const removed = meetings.pop()!;
  expect(await apply("removed")).toMatchObject({ written: 1, reads: single.reads });
  expect(await h.live()).toHaveLength(199);
  meetings.push(removed);
  expect(await apply("restored")).toMatchObject({ written: 1, reads: single.reads });
  expect((await h.live()).find(row => row._id === original._id)).toMatchObject({ title: "Moved again", revision: 5 });
});

test("only a Google Calendar private address is accepted, and only from the workspace owner", async () => {
  const h = await setup();
  for (const url of ["https://example.org/cal.ics", address.replace("/private-", "/public-"), "nonsense"]) {
    await expect(h.connect(url)).rejects.toThrow(/CALENDAR_FEED_ADDRESS_INVALID/);
  }
  await expect(h.connect(address, h.reader)).rejects.toThrow();
  served.status = 404;
  await expect(h.connect()).rejects.toThrow(/CALENDAR_FEED_NOT_FOUND/);
  served.status = 200;
  served.text = "<html>not a calendar</html>";
  await expect(h.connect()).rejects.toThrow(/CALENDAR_FEED_NOT_CALENDAR/);
  expect(served.requests.filter(url => url !== address)).toEqual([]);
  expect(await h.status()).toEqual([]);
});

test("pasting a reset address for the same calendar replaces the old one instead of adding a second", async () => {
  const h = await setup();
  const first = await h.connect();
  await h.run();
  // A new connection revision must reconcile even when all the feed hashes match.
  const original = (await h.live()).find(row => row.title === "Dentist")!;
  await h.t.run(({ db }) => db.patch(original._id, { title: "Stale title" }));
  const second = await h.connect(address.replace("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"));
  await h.run();
  expect(second.publicId).toBe(first.publicId);
  expect(await h.status()).toHaveLength(1);
  expect((await h.live()).find(row => row._id === original._id)).toMatchObject({ title: "Dentist", revision: 2 });
});

test("a failed read keeps the events and backs off; refresh now is limited to once a minute", async () => {
  const h = await setup();
  const { publicId } = await h.connect();
  await h.run();
  served.status = 503;
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  let [feed] = await h.status();
  expect(feed).toMatchObject({ lastError: "transient" });
  expect(Math.round((feed.nextAt - Date.now()) / minute)).toBe(15);
  expect(await h.live()).toHaveLength(4);
  vi.advanceTimersByTime(15 * minute);
  await h.run();
  [feed] = await h.status();
  expect(Math.round((feed.nextAt - Date.now()) / minute)).toBe(30);

  served.status = 200;
  const refresh = () => h.owner.mutation(api.refreshNow, { workspaceId: h.workspaceId, publicId });
  vi.advanceTimersByTime(2 * minute);
  expect(await refresh()).toEqual({ queued: true });
  await h.run();
  expect(await refresh()).toEqual({ queued: false });
  [feed] = await h.status();
  expect(feed).toMatchObject({ lastError: null, eventCount: 4 });
});

test("pausing or disconnecting stops reads; disconnecting hides the calendar's events and purging removes them", async () => {
  const h = await setup();
  const { publicId } = await h.connect();
  await h.run();
  const connection = () => h.t.run(async ({ db }) => (await db.query("integrationConnections").collect())[0]);
  const change = async (name: "pause" | "resume" | "disconnect" | "purgePage") => h.owner.mutation(anyApi.connections[name], {
    workspaceId: h.workspaceId, publicId, operationId: crypto.randomUUID(), expectedRevision: (await connection()).revision });
  await change("pause");
  expect((await h.status())[0].nextAt).toBeNull();
  const requests = served.requests.length;
  vi.advanceTimersByTime(60 * minute);
  await h.run();
  expect(served.requests.length).toBe(requests);
  await change("resume");
  await h.run();
  expect(served.requests.length).toBe(requests + 1);

  // The Calendar page shows the feed's events with their titles until the calendar is disconnected.
  const week = async () => (await h.owner.query(anyApi.calendar.list, { workspaceId: h.workspaceId, localDate: "2026-12-07",
    view: "week", timezone: "UTC" })).events.map((row: { title?: string; provider: string }) => [row.title, row.provider]);
  expect((await week()).sort()).toEqual([["Dentist", "ical"], ["Stand up", "ical"], ["Stand up", "ical"], ["Stand up", "ical"]]);
  await change("disconnect");
  expect(await h.status()).toEqual([]);
  vi.advanceTimersByTime(60 * minute);
  await h.run();
  expect(served.requests.length).toBe(requests + 1);
  expect(await week()).toEqual([]);
  while (!(await connection()).purgeComplete) await change("purgePage");
  expect(await h.events()).toEqual([]);
});
