import ICAL from "ical.js";
import { zonedClock, type Interval } from "./calendarTime";

/**
 * Reading a calendar's private iCal feed (Google Calendar's "Secret address in iCal format").
 *
 * A personal feed holds every event ever saved, so the text is first cut down to the events that
 * can touch the sync window: repeating ones and those dated near it. Only that remainder is parsed,
 * and repeating events are expanded into the instances inside the window.
 */

export type FeedInstance =
  | { kind: "timed"; externalEventId: string; seriesId?: string; startAt: number; endAt: number; timezone: string;
      title?: string; availability: "free" | "tentative" | "busy" }
  | { kind: "all_day"; externalEventId: string; seriesId?: string; startDate: string; endDate: string; timezone: string;
      title?: string; availability: "free" | "tentative" | "busy" };

export type ParsedFeed = { name?: string; timezone: string; instances: FeedInstance[]; truncated: boolean };

/** Instances kept per sync. A personal calendar rarely has more than a few hundred in the window. */
export const maxInstances = 3000;
/** Occurrences stepped through per repeating event, counted from its first one. */
const maxSteps = 20_000;
const dayMs = 86_400_000;

/** Google Calendar's private feed address: https, calendar.google.com, /calendar/ical/<id>/private-<key>/basic.ics. */
export function normalizeFeedUrl(input: string): string | undefined {
  let url: URL;
  try {
    url = new URL(input.trim().replace(/^webcal:\/\//i, "https://"));
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.hostname !== "calendar.google.com" || url.port || url.username || url.password ||
      url.search || url.hash) return;
  const match = /^\/calendar\/ical\/([^/]{1,256})\/(private-[0-9a-f]{16,64})\/basic\.ics$/i.exec(url.pathname);
  if (!match) return;
  return "https://calendar.google.com" + url.pathname;
}

async function sha256(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** An opaque account ID for a feed: its address names the calendar, so the same calendar is never connected twice. */
export async function feedAccountId(url: string) {
  return "ical-" + (await sha256(url.replace(/\/private-[0-9a-f]+\//i, "/"))).slice(0, 40);
}

function unfold(text: string) {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

function headerValue(lines: string[], name: string) {
  const line = lines.find(line => line.toUpperCase().startsWith(name + ":"));
  return line?.slice(name.length + 1).trim() || undefined;
}

/** The calendar's name and time zone from the feed's header, read without parsing events. */
export function feedHeader(text: string) {
  const header = unfold(text.slice(0, 64 * 1024));
  if (!header[0]?.trim().toUpperCase().startsWith("BEGIN:VCALENDAR")) return;
  const until = header.findIndex(line => /^BEGIN:(VEVENT|VTIMEZONE)/i.test(line));
  const lines = until < 0 ? header : header.slice(0, until);
  return { name: unescapeText(headerValue(lines, "X-WR-CALNAME")), timezone: headerValue(lines, "X-WR-TIMEZONE") };
}

function unescapeText(value: string | undefined) {
  return value?.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");
}

function compactDate(value: string | undefined) {
  const digits = value?.split(":").pop()?.trim().slice(0, 8);
  return digits && /^\d{8}$/.test(digits) ? digits : undefined;
}

/** Keeps the calendar header, its time zones and the events that can reach the window. */
export function prefilter(text: string, window: Interval) {
  const lines = unfold(text);
  const from = new Date(window.startAt - 2 * dayMs).toISOString().slice(0, 10).replaceAll("-", "");
  const until = new Date(window.endAt + 2 * dayMs).toISOString().slice(0, 10).replaceAll("-", "");
  const kept: string[] = [];
  let block: string[] | undefined;
  for (const line of lines) {
    if (/^BEGIN:VEVENT$/i.test(line.trim())) { block = [line]; continue; }
    if (block) {
      block.push(line);
      if (!/^END:VEVENT$/i.test(line.trim())) continue;
      const field = (name: string) => block!.find(l => l.toUpperCase().startsWith(name + ":") || l.toUpperCase().startsWith(name + ";"));
      const rule = field("RRULE");
      const start = compactDate(field("DTSTART"));
      const ruleUntil = rule && /UNTIL=(\d{8})/i.exec(rule)?.[1];
      const recurring = !!rule || !!field("RDATE");
      const keep = recurring ? !(ruleUntil && ruleUntil < from) && !(start && start > until)
        : !!field("RECURRENCE-ID") ? true : !!start && start >= from && start <= until;
      if (keep) kept.push(...block);
      block = undefined;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\r\n");
}

function iana(tzid: string | undefined) {
  if (!tzid || tzid.length > 100 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(tzid)) return;
  try {
    return zonedClock(tzid);
  } catch {
    return;
  }
}

/** The instant an iCal time names: UTC, an IANA zone, the feed's zone for floating times, or the feed's own VTIMEZONE. */
function instant(time: ICAL.Time, fallback: ReturnType<typeof zonedClock>) {
  const tzid = (time as unknown as { timezone?: string }).timezone ?? time.zone?.tzid;
  if (time.zone?.tzid === "UTC" || tzid === "UTC" || tzid === "Z") {
    return Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
  }
  const clock = tzid && tzid !== "floating" ? iana(tzid) : fallback;
  const date = `${String(time.year).padStart(4, "0")}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;
  if (clock) return clock.at(date, time.hour * 60 + time.minute) + time.second * 1000;
  return time.toUnixTime() * 1000; // A named zone defined only by the feed's VTIMEZONE.
}

function dateOf(time: ICAL.Time) {
  return `${String(time.year).padStart(4, "0")}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;
}

function addDays(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * dayMs).toISOString().slice(0, 10);
}

function title(value: unknown) {
  if (typeof value !== "string") return;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned ? Array.from(cleaned).slice(0, 512).join("") : undefined;
}

function availability(component: ICAL.Component): "free" | "tentative" | "busy" {
  if (String(component.getFirstPropertyValue("transp") ?? "").toUpperCase() === "TRANSPARENT") return "free";
  return String(component.getFirstPropertyValue("status") ?? "").toUpperCase() === "TENTATIVE" ? "tentative" : "busy";
}

function cancelled(component: ICAL.Component) {
  return String(component.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED";
}

/** Parses a feed's text into the instances that overlap the window, earliest first. */
export async function parseFeed(text: string, window: Interval): Promise<ParsedFeed | undefined> {
  const header = feedHeader(text);
  if (!header) return;
  const timezone = iana(header.timezone)?.timezone ?? "UTC";
  const fallback = zonedClock(timezone);
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(prefilter(text, window)) as unknown as unknown[]);
  } catch {
    return;
  }
  for (const zone of root.getAllSubcomponents("vtimezone")) {
    try { ICAL.TimezoneService.register(zone); } catch { /* A broken zone only matters to its own events. */ }
  }
  const masters = new Map<string, ICAL.Event>();
  const exceptions: ICAL.Event[] = [];
  for (const component of root.getAllSubcomponents("vevent")) {
    const event = new ICAL.Event(component);
    if (!event.uid || !event.startDate) continue;
    if (event.isRecurrenceException()) exceptions.push(event);
    else masters.set(event.uid, event);
  }
  for (const exception of exceptions) {
    const master = masters.get(exception.uid);
    if (master?.isRecurring()) master.relateException(exception);
    else if (!master) masters.set(exception.uid + "#" + exception.recurrenceId?.toString(), exception);
  }

  const instances: FeedInstance[] = [];
  let truncated = false;
  const push = async (uid: string, recurrence: string | undefined, item: ICAL.Event, start: ICAL.Time, end: ICAL.Time | undefined) => {
    if (cancelled(item.component)) return;
    const base = { externalEventId: "ical-" + (await sha256(uid + "|" + (recurrence ?? ""))).slice(0, 48),
      ...(recurrence !== undefined && { seriesId: "ical-" + (await sha256(uid)).slice(0, 48) }),
      title: title(item.summary), availability: availability(item.component) };
    if (start.isDate) {
      const startDate = dateOf(start);
      const endDate = end && end.isDate && dateOf(end) > startDate ? dateOf(end) : addDays(startDate, 1);
      const startAt = fallback.at(startDate, 0), endAt = fallback.at(endDate, 0);
      if (endAt <= window.startAt || startAt >= window.endAt) return;
      instances.push({ kind: "all_day", ...base, startDate, endDate, timezone });
    } else {
      const startAt = instant(start, fallback);
      const endAt = end && !end.isDate ? instant(end, fallback) : startAt;
      if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return;
      const zone = (start as unknown as { timezone?: string }).timezone ?? start.zone?.tzid;
      if (Math.max(endAt, startAt + 60_000) <= window.startAt || startAt >= window.endAt) return;
      // A zero-length meeting still occupies its minute on the calendar.
      instances.push({ kind: "timed", ...base, startAt, endAt: Math.max(endAt, startAt + 60_000),
        timezone: iana(zone)?.timezone ?? timezone });
    }
  };
  for (const event of masters.values()) {
    if (instances.length >= maxInstances) { truncated = true; break; }
    try {
      if (!event.isRecurring()) {
        await push(event.uid, event.isRecurrenceException() ? event.recurrenceId?.toString() : undefined, event, event.startDate, event.endDate);
        continue;
      }
      const iterator = event.iterator();
      for (let step = 0, next = iterator.next(); next && step < maxSteps; step++, next = iterator.next()) {
        const details = event.getOccurrenceDetails(next);
        if (instant(details.startDate, fallback) >= window.endAt) break;
        await push(event.uid, details.recurrenceId.toString(), details.item, details.startDate, details.endDate);
        if (instances.length >= maxInstances) { truncated = true; break; }
      }
    } catch {
      // One unreadable event is left out; the rest of the calendar still syncs.
    }
  }
  instances.sort((a, b) => (a.kind === "timed" ? a.startAt : Date.parse(a.startDate)) - (b.kind === "timed" ? b.startAt : Date.parse(b.startDate)));
  return { name: title(header.name), timezone, instances, truncated };
}
