import { expect, test } from "vitest";
import { feedAccountId, feedHeader, normalizeFeedUrl, parseFeed, prefilter } from "../convex/model/calendarFeedParse";

const chicago = `BEGIN:VTIMEZONE
TZID:America/Chicago
X-LIC-LOCATION:America/Chicago
BEGIN:DAYLIGHT
TZOFFSETFROM:-0600
TZOFFSETTO:-0500
TZNAME:CDT
DTSTART:19700308T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:-0500
TZOFFSETTO:-0600
TZNAME:CST
DTSTART:19701101T020000
RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU
END:STANDARD
END:VTIMEZONE`;

// Shaped like Google Calendar's basic.ics: folded lines, CRLF, X-WR headers, IANA TZIDs.
const feed = [
  "BEGIN:VCALENDAR", "PRODID:-//Google Inc//Google Calendar 70.9054//EN", "VERSION:2.0", "CALSCALE:GREGORIAN",
  "METHOD:PUBLISH", "X-WR-CALNAME:Will Personal", "X-WR-TIMEZONE:America/Chicago", chicago,
  // Weekly on Mondays 09:00 Chicago, across the November DST change; one skipped, one moved, one cancelled.
  "BEGIN:VEVENT", "DTSTART;TZID=America/Chicago:20261019T090000", "DTEND;TZID=America/Chicago:20261019T093000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE;TZID=America/Chicago:20261109T090000", "DTSTAMP:20261201T000000Z",
  "UID:weekly@google.com", "SUMMARY:Stand", "  up", "END:VEVENT",
  "BEGIN:VEVENT", "DTSTART;TZID=America/Chicago:20261117T140000", "DTEND;TZID=America/Chicago:20261117T150000",
  "RECURRENCE-ID;TZID=America/Chicago:20261116T090000", "UID:weekly@google.com", "SUMMARY:Stand up (moved)", "END:VEVENT",
  "BEGIN:VEVENT", "DTSTART;TZID=America/Chicago:20261123T090000", "DTEND;TZID=America/Chicago:20261123T093000",
  "RECURRENCE-ID;TZID=America/Chicago:20261123T090000", "STATUS:CANCELLED", "UID:weekly@google.com", "SUMMARY:Stand up", "END:VEVENT",
  // An all-day event Google marks as free.
  "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20261126", "DTEND;VALUE=DATE:20261128", "TRANSP:TRANSPARENT",
  "UID:holiday@google.com", "SUMMARY:Thanksgiving", "END:VEVENT",
  // A one-off in UTC, tentative.
  "BEGIN:VEVENT", "DTSTART:20261105T170000Z", "DTEND:20261105T180000Z", "STATUS:TENTATIVE",
  "UID:lunch@google.com", "SUMMARY:Lunch\\, maybe", "END:VEVENT",
  // Long past: dropped before parsing, as is a series that ended years ago.
  "BEGIN:VEVENT", "DTSTART:20150101T170000Z", "DTEND:20150101T180000Z", "UID:old@google.com", "SUMMARY:Old", "END:VEVENT",
  "BEGIN:VEVENT", "DTSTART:20150105T170000Z", "DTEND:20150105T180000Z", "RRULE:FREQ=DAILY;UNTIL=20160101T000000Z",
  "UID:ended@google.com", "SUMMARY:Ended", "END:VEVENT",
  "END:VCALENDAR", "",
].join("\r\n");

const window = { startAt: Date.parse("2026-11-01T00:00:00Z"), endAt: Date.parse("2026-12-01T00:00:00Z") };

test("a Google feed address is accepted only in its exact private form", () => {
  const good = "https://calendar.google.com/calendar/ical/will%40gmail.com/private-0123456789abcdef0123456789abcdef/basic.ics";
  expect(normalizeFeedUrl("  " + good + "  ")).toBe(good);
  expect(normalizeFeedUrl(good.replace("https://", "webcal://"))).toBe(good);
  for (const bad of [good.replace("https:", "http:"), good + "?x=1", good.replace("calendar.google.com", "evil.example"),
    good.replace("/private-", "/public-"), good.replace("basic.ics", "full.ics"), "https://user@calendar.google.com/calendar/ical/a/private-0123456789abcdef/basic.ics",
    "not a url"]) expect(normalizeFeedUrl(bad)).toBeUndefined();
});

test("the same calendar gets the same account ID even after its private key is reset", async () => {
  const a = await feedAccountId("https://calendar.google.com/calendar/ical/x/private-0123456789abcdef/basic.ics");
  const b = await feedAccountId("https://calendar.google.com/calendar/ical/x/private-fedcba9876543210/basic.ics");
  const c = await feedAccountId("https://calendar.google.com/calendar/ical/y/private-0123456789abcdef/basic.ics");
  expect(a).toBe(b);
  expect(a).not.toBe(c);
  expect(a).toMatch(/^ical-[0-9a-f]{40}$/);
});

test("the header gives the calendar's name and zone, and anything else is not a calendar", () => {
  expect(feedHeader(feed)).toEqual({ name: "Will Personal", timezone: "America/Chicago" });
  expect(feedHeader("<html>")).toBeUndefined();
});

test("old one-offs and ended series are dropped before parsing", () => {
  const kept = prefilter(feed, window);
  expect(kept).not.toContain("old@google.com");
  expect(kept).not.toContain("ended@google.com");
  expect(kept).toContain("weekly@google.com");
  expect(kept).toContain("BEGIN:VTIMEZONE");
});

test("repeating events expand across a DST change with skipped, moved and cancelled occurrences", async () => {
  const parsed = (await parseFeed(feed, window))!;
  expect(parsed).toMatchObject({ name: "Will Personal", timezone: "America/Chicago", truncated: false });
  const timed = parsed.instances.filter(i => i.kind === "timed");
  const at = (iso: string) => Date.parse(iso);
  expect(timed.map(i => [i.title, new Date(i.startAt).toISOString(), (i.endAt - i.startAt) / 60_000, i.availability])).toEqual([
    ["Stand up", "2026-11-02T15:00:00.000Z", 30, "busy"], // CST from Nov 1: 09:00 is 15:00Z.
    ["Lunch, maybe", "2026-11-05T17:00:00.000Z", 60, "tentative"],
    // Nov 9 is skipped by EXDATE.
    ["Stand up (moved)", "2026-11-17T20:00:00.000Z", 60, "busy"],
    // Nov 23 is cancelled.
    ["Stand up", "2026-11-30T15:00:00.000Z", 30, "busy"],
  ]);
  expect(timed[0].startAt).toBe(at("2026-11-02T15:00:00Z"));
  const series = timed.filter(i => i.title?.startsWith("Stand up"));
  expect(new Set(series.map(i => i.seriesId)).size).toBe(1);
  expect(new Set(series.map(i => i.externalEventId)).size).toBe(series.length);
  for (const instance of timed) expect(instance.externalEventId).toMatch(/^ical-[0-9a-f]{48}$/);
  expect(parsed.instances.filter(i => i.kind === "all_day")).toEqual([expect.objectContaining({
    kind: "all_day", title: "Thanksgiving", startDate: "2026-11-26", endDate: "2026-11-28", availability: "free",
    timezone: "America/Chicago" })]);
});

test("instance IDs are stable between syncs, so an unchanged calendar rewrites nothing", async () => {
  const first = (await parseFeed(feed, window))!.instances.map(i => i.externalEventId);
  const second = (await parseFeed(feed, window))!.instances.map(i => i.externalEventId);
  expect(second).toEqual(first);
});
