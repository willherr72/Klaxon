import { ConvexError, type Infer } from "convex/values";
import type { outlookChange } from "./outlookEvents";
import { zonedClock } from "./calendarTime";
import { outlookZone } from "./outlookWindowsZones";

function invalid(): never {
  throw new ConvexError("INVALID_OUTLOOK_DELTA_PAGE");
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

export function validGraphCalendarId(calendarId: string) {
  return /^[A-Za-z0-9._:@/+~=-]{1,512}$/.test(calendarId) && !calendarId.split("/").some(part => part === "." || part === "..");
}

function calendarSegment(calendarId: string) {
  if (!validGraphCalendarId(calendarId)) return invalid();
  return encodeURIComponent(calendarId);
}

export function initialGraphView(calendarId: string, window: { startAt: number; endAt: number }) {
  const url = new URL("https://graph.microsoft.com/v1.0/me/calendars/" + calendarSegment(calendarId) + "/calendarView/delta()");
  url.searchParams.set("startDateTime", new Date(window.startAt).toISOString());
  url.searchParams.set("endDateTime", new Date(window.endAt).toISOString());
  return url.href;
}

type GraphToken = "$skiptoken" | "$deltatoken";

function continuationToken(url: URL): GraphToken | undefined {
  const [key] = url.searchParams.keys();
  if (!key || url.search.includes("&") || !url.searchParams.get(key)) return;
  if (key === "$skipToken" || key === "$skiptoken") return "$skiptoken";
  if (key === "$deltaToken" || key === "$deltatoken") return "$deltatoken";
}

export function graphDeltaEndpoint(value: unknown) {
  if (typeof value !== "string" || value.length > 16_384 || new TextEncoder().encode(value).length > 16_384 ||
      !value.startsWith("https://graph.microsoft.com/") || /[\x00-\x20\x7f\\#]/.test(value) || !URL.canParse(value)) return invalid();
  const url = new URL(value);
  // Match the original path too. URL parsing otherwise removes dot segments before validation.
  const path = /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/(?:calendars\/([^/?]+)\/)?calendarView\/delta(?:\(\))?\/?\?/i.exec(value);
  if (url.origin !== "https://graph.microsoft.com" || !path) return invalid();
  let linkedCalendar: string | undefined;
  if (path[1] !== undefined) {
    try { linkedCalendar = decodeURIComponent(path[1]); } catch { return invalid(); }
    if (!validGraphCalendarId(linkedCalendar)) return invalid();
  }
  return { url, linkedCalendar, token: continuationToken(url) };
}

// A primary-calendar alias needs the calendar ID resolved for this account by
// the trusted caller. The URL alone cannot establish that identity.
export function graphCursorKind(value: unknown, calendarId: string, primaryCalendarId?: string): GraphToken {
  const { linkedCalendar, token } = graphDeltaEndpoint(value);
  if (!validGraphCalendarId(calendarId) || (linkedCalendar ?? primaryCalendarId) !== calendarId || !token) return invalid();
  return token;
}

export function graphCursor(value: unknown, calendarId: string, primaryCalendarId?: string, token?: GraphToken): string {
  const kind = graphCursorKind(value, calendarId, primaryCalendarId);
  if (typeof value !== "string" || (token && token !== kind)) return invalid();
  return value;
}

export function graphDeltaPage(value: unknown, calendarId: string, primaryCalendarId?: string) {
  const page = object(value);
  if (Object.hasOwn(page, "error") || !Array.isArray(page.value)) return invalid();
  if (page.value.length > 50) throw new ConvexError("OUTLOOK_PAGE_LIMIT");
  const next = Object.hasOwn(page, "@odata.nextLink");
  if (next === Object.hasOwn(page, "@odata.deltaLink")) return invalid();
  const cursor = next ? graphCursor(page["@odata.nextLink"], calendarId, primaryCalendarId, "$skiptoken")
    : graphCursor(page["@odata.deltaLink"], calendarId, primaryCalendarId, "$deltatoken");
  return { cursor, next, events: page.value as unknown[] };
}

export function mapGraphDelta(value: unknown, calendarId: string, primaryCalendarId: string | undefined, allowTitle: boolean) {
  const { cursor, next, events } = graphDeltaPage(value, calendarId, primaryCalendarId);
  return { cursor, next, mapped: events.map(event => graphChange(event, allowTitle)) };
}

export function startGraphSnapshot(calendarId: string, primaryCalendarId: string | undefined, expiredCursor: string, allowTitle: boolean) {
  graphCursor(expiredCursor, calendarId, primaryCalendarId);
  const visited = new Set([expiredCursor]);
  const changes: Exclude<Infer<typeof outlookChange>, { kind: "removed" }>[] = [];
  const eventIds = new Set<string>();
  return (page: unknown) => {
    const { cursor, next, mapped } = mapGraphDelta(page, calendarId, primaryCalendarId, allowTitle);
    if (visited.has(cursor)) return invalid();
    // The expired position is already in the set before the first page.
    if (visited.size > 4 || (visited.size === 4 && next)) throw new ConvexError("OUTLOOK_SNAPSHOT_LIMIT");
    visited.add(cursor);
    for (const change of mapped) {
      // Only a complete, unambiguous active snapshot can establish absence.
      if (change.kind === "unversioned_removal" || change.kind === "removed" || eventIds.has(change.externalEventId)) {
        throw new ConvexError("OUTLOOK_SNAPSHOT_AMBIGUOUS");
      }
      eventIds.add(change.externalEventId);
      changes.push(change);
    }
    return { changes, cursor, next };
  };
}

export function graphSnapshot(pages: { requestCursor: string | null; graphPage: unknown }[], calendarId: string,
  primaryCalendarId: string | undefined, expiredCursor: string, allowTitle: boolean) {
  if (!pages.length || pages.length > 4) throw new ConvexError("OUTLOOK_SNAPSHOT_LIMIT");
  const append = startGraphSnapshot(calendarId, primaryCalendarId, expiredCursor, allowTitle);
  let request: string | null = null;
  for (const [index, page] of pages.entries()) {
    if (page.requestCursor !== request) return invalid();
    const snapshot = append(page.graphPage);
    if (snapshot.next !== (index < pages.length - 1)) return invalid();
    if (!snapshot.next) return { changes: snapshot.changes, cursor: snapshot.cursor };
    request = snapshot.cursor;
  }
  return invalid();
}

// Parse the whole milliseconds and the remaining 100 ns ticks independently.
function wallTime(value: unknown) {
  if (typeof value !== "string") return invalid();
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) return invalid();
  const fraction = (match[2] ?? "").padEnd(7, "0");
  const iso = match[1] + "." + fraction.slice(0, 3) + "Z";
  const millis = Date.parse(iso);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== iso) return invalid();
  return { millis, ticks: Number(fraction.slice(3)) };
}

function wallMillis(value: unknown) {
  const { millis, ticks } = wallTime(value);
  if (ticks !== 0) return invalid();
  return millis;
}

function sourceVersion(value: unknown) {
  if (typeof value !== "string" || !value.endsWith("Z")) return invalid();
  const { millis, ticks } = wallTime(value.slice(0, -1));
  return { sourceUpdatedAt: millis, ...(ticks !== 0 && { sourceSubmillisecondTicks: ticks }) };
}

const availability = { busy: "busy", free: "free", tentative: "tentative",
  oof: "out_of_office", workingElsewhere: "working_elsewhere", unknown: "unknown" } as const;

type UnversionedRemoval = { kind: "unversioned_removal"; externalEventId: string };

export function graphChange(value: unknown, allowTitle: boolean): Infer<typeof outlookChange> | UnversionedRemoval {
  const row = object(value);
  const externalEventId = row.id;
  if (typeof externalEventId !== "string" || !/^[A-Za-z0-9._:@/+~=-]{1,1024}$/.test(externalEventId)) return invalid();
  if (Object.hasOwn(row, "@removed")) {
    if (object(row["@removed"]).reason !== "deleted") return invalid();
    if (row.lastModifiedDateTime === undefined) return { kind: "unversioned_removal", externalEventId };
    return { kind: "removed", externalEventId, ...sourceVersion(row.lastModifiedDateTime) };
  }
  const version = sourceVersion(row.lastModifiedDateTime);
  if (row.type === "seriesMaster") return invalid();
  if (row.isCancelled === true) return { kind: "removed", externalEventId, ...version };
  if (row.isCancelled !== false || typeof row.isAllDay !== "boolean" ||
      (row.type !== "singleInstance" && row.type !== "occurrence" && row.type !== "exception") ||
      typeof row.showAs !== "string" || !Object.hasOwn(availability, row.showAs)) return invalid();

  const start = object(row.start), end = object(row.end);
  if (typeof start.timeZone !== "string" || typeof end.timeZone !== "string") return invalid();
  const startZone = outlookZone(start.timeZone), endZone = outlookZone(end.timeZone);
  const seriesId = row.seriesMasterId, title = allowTitle ? row.subject : undefined;
  if ((seriesId != null && typeof seriesId !== "string") || (title != null && typeof title !== "string")) return invalid();
  const fields = { externalEventId, ...version, timezone: startZone,
    availability: availability[row.showAs as keyof typeof availability],
    ...(seriesId != null ? { seriesId } : {}), ...(title != null ? { title } : {}) };
  const startMs = wallMillis(start.dateTime), endMs = wallMillis(end.dateTime);
  if (row.isAllDay) {
    if (startZone !== endZone || startMs % 86_400_000 || endMs % 86_400_000) return invalid();
    return { kind: "all_day", ...fields, startDate: new Date(startMs).toISOString().slice(0, 10),
      endDate: new Date(endMs).toISOString().slice(0, 10) };
  }
  const localClock = (zone: string) => zone === "UTC" ? undefined : zonedClock(zone);
  const startClock = localClock(startZone);
  const endClock = endZone === startZone ? startClock : localClock(endZone);
  return { kind: "timed", ...fields, startAt: startClock?.uniqueInstant(startMs) ?? startMs,
    endAt: endClock?.uniqueInstant(endMs) ?? endMs };
}
