import { expect, test } from "vitest";
import { accountSource, feedAccountId, feedHeader, feedSource, normalizeFeedUrl, parseFeed, prefilter } from "../convex/model/calendarFeedParse";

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

// Shaped like an Outlook / Exchange Online published calendar: Windows zone names, no X-WR-TIMEZONE,
// Outlook's show-as in X-MICROSOFT-CDO-BUSYSTATUS and a calendar simply named "Calendar".
const outlook = [
  "BEGIN:VCALENDAR", "METHOD:PUBLISH", "PRODID:Microsoft Exchange Server 2010", "VERSION:2.0", "X-WR-CALNAME:Calendar",
  "BEGIN:VTIMEZONE", "TZID:Central Standard Time",
  "BEGIN:STANDARD", "DTSTART:16010101T020000", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0600",
  "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:16010101T020000", "TZOFFSETFROM:-0600", "TZOFFSETTO:-0500",
  "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3", "END:DAYLIGHT", "END:VTIMEZONE",
  "BEGIN:VEVENT", "DESCRIPTION:\\n", "RRULE:FREQ=WEEKLY;UNTIL=20270101T150000Z;INTERVAL=1;BYDAY=MO;WKST=SU",
  "UID:040000008200E00074C5B7101A82E00800000000A1B2C3D4E5F6A701000000000000000010000000",
  "SUMMARY:Team sync", "DTSTART;TZID=Central Standard Time:20261026T090000", "DTEND;TZID=Central Standard Time:20261026T093000",
  "CLASS:PUBLIC", "PRIORITY:5", "DTSTAMP:20261201T000000Z", "TRANSP:OPAQUE", "STATUS:CONFIRMED", "SEQUENCE:0",
  "X-MICROSOFT-CDO-BUSYSTATUS:BUSY", "END:VEVENT",
  "BEGIN:VEVENT", "UID:tentative-1", "SUMMARY:Vendor call", "DTSTART;TZID=Central Standard Time:20261028T130000",
  "DTEND;TZID=Central Standard Time:20261028T140000", "TRANSP:OPAQUE", "STATUS:CONFIRMED",
  "X-MICROSOFT-CDO-BUSYSTATUS:TENTATIVE", "END:VEVENT",
  "BEGIN:VEVENT", "UID:remote-1", "SUMMARY:Working from home", "DTSTART;TZID=Central Standard Time:20261029T080000",
  "DTEND;TZID=Central Standard Time:20261029T170000", "TRANSP:OPAQUE", "X-MICROSOFT-CDO-BUSYSTATUS:WORKINGELSEWHERE", "END:VEVENT",
  "BEGIN:VEVENT", "UID:pto-1", "SUMMARY:PTO", "DTSTART;VALUE=DATE:20261030", "DTEND;VALUE=DATE:20261031",
  "TRANSP:TRANSPARENT", "X-MICROSOFT-CDO-BUSYSTATUS:OOF", "END:VEVENT",
  "END:VCALENDAR", "",
].join("\r\n");
const outlookAddress = "https://outlook.office365.com/owa/calendar/0f1e2d3c4b5a69788796a5b4c3d2e1f0@example.com/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678901234567/calendar.ics";

test("an Outlook published calendar address is accepted in its ICS form only", () => {
  expect(normalizeFeedUrl(" " + outlookAddress + " ")).toBe(outlookAddress);
  expect(normalizeFeedUrl(outlookAddress.replace("https://", "webcal://"))).toBe(outlookAddress);
  expect(normalizeFeedUrl(outlookAddress.replace("calendar.ics", "reachcalendar.ics"))).toBe(outlookAddress.replace("calendar.ics", "reachcalendar.ics"));
  const live = "https://outlook.live.com/owa/calendar/00000000-0000-0000-0000-000000000000/0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9/cid-0123456789ABCDEF/calendar.ics";
  expect(normalizeFeedUrl(live)).toBe(live);
  for (const bad of [outlookAddress.replace("calendar.ics", "calendar.html"), outlookAddress + "?x=1",
    outlookAddress.replace("outlook.office365.com", "outlook.office365.com.evil.example"), outlookAddress.replace("https:", "http:"),
    "https://outlook.office365.com/owa/calendar/abc@example.com/short/calendar.ics",
    "https://outlook.office365.com/owa/calendar/calendar.ics"]) expect(normalizeFeedUrl(bad)).toBeUndefined();
  expect(feedSource(outlookAddress)).toBe("outlook");
});

test("an Outlook calendar keeps its account ID when its publishing key is reset, and is marked as Outlook", async () => {
  const a = await feedAccountId(outlookAddress);
  const b = await feedAccountId(outlookAddress.replace("a1b2c3d4e5f6", "ffffffffffff"));
  const c = await feedAccountId(outlookAddress.replace("0f1e2d3c", "99999999"));
  expect(a).toBe(b);
  expect(a).not.toBe(c);
  expect(a).toMatch(/^ical-outlook-[0-9a-f]{40}$/);
  expect(accountSource(a)).toBe("outlook");
  expect(accountSource(await feedAccountId("https://calendar.google.com/calendar/ical/x/private-0123456789abcdef/basic.ics"))).toBe("google");
});

test("an Outlook feed's Windows zone names and show-as are read", async () => {
  expect(feedHeader(outlook)).toEqual({ name: "Calendar", timezone: "Central Standard Time" });
  const parsed = (await parseFeed(outlook, { startAt: Date.parse("2026-10-26T00:00:00Z"), endAt: Date.parse("2026-11-10T00:00:00Z") }))!;
  expect(parsed.timezone).toBe("America/Chicago");
  expect(parsed.instances.map(i => [i.title, i.kind === "timed" ? new Date(i.startAt).toISOString() : i.startDate,
    i.availability, i.timezone])).toEqual([
    ["Team sync", "2026-10-26T14:00:00.000Z", "busy", "America/Chicago"], // CDT until Nov 1.
    ["Vendor call", "2026-10-28T18:00:00.000Z", "tentative", "America/Chicago"],
    ["Working from home", "2026-10-29T13:00:00.000Z", "free", "America/Chicago"],
    ["PTO", "2026-10-30", "busy", "America/Chicago"],
    ["Team sync", "2026-11-02T15:00:00.000Z", "busy", "America/Chicago"], // CST from Nov 1.
    ["Team sync", "2026-11-09T15:00:00.000Z", "busy", "America/Chicago"],
  ]);
});

test("a zone the Windows table does not list still resolves through the feed's own VTIMEZONE", async () => {
  const renamed = outlook.replaceAll("Central Standard Time", "Custom Plant Time");
  const parsed = (await parseFeed(renamed, { startAt: Date.parse("2026-10-26T00:00:00Z"), endAt: Date.parse("2026-10-27T00:00:00Z") }))!;
  expect(parsed.instances.map(i => i.kind === "timed" && new Date(i.startAt).toISOString())).toEqual(["2026-10-26T14:00:00.000Z"]);
});
