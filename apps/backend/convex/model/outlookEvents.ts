import { ConvexError, type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { overlapFields } from "./calendarOverlap";
import { calendarRowsInRange } from "./calendarStore";
import { overlaps, validateInstant, zonedClock, type Interval } from "./calendarTime";
import { integrationTables } from "./integrations";

const identity = { externalEventId: v.string(), sourceUpdatedAt: v.number(), sourceSubmillisecondTicks: v.optional(v.number()) };
const metadata = { timezone: v.string(), availability: integrationTables.calendarEvents.validator.fields.availability,
  title: v.optional(v.string()), seriesId: v.optional(v.string()) };

// The trusted caller supplies expanded instances and omits fields outside the consent policy.
export const outlookChange = v.union(
  v.object({ kind: v.literal("removed"), ...identity }),
  v.object({ kind: v.literal("timed"), ...identity, ...metadata, startAt: v.number(), endAt: v.number() }),
  v.object({ kind: v.literal("all_day"), ...identity, ...metadata, startDate: v.string(), endDate: v.string() }),
);

type Change = Infer<typeof outlookChange>;
type Scope = { workspaceId: Id<"workspaces">; connectionId: Id<"integrationConnections">; calendarId: string };
type Projection = Pick<Doc<"calendarEvents">, "title" | "seriesId" | "availability" | "startAt" | "endAt" |
  "localDate" | "endLocalDate" | "timezone" | "allDay" | "overlapPivot">;

function boundedId(value: string) {
  if (!/^[A-Za-z0-9._:@/+~=-]{1,1024}$/u.test(value)) throw new ConvexError("INVALID_OUTLOOK_EVENT");
}

function normalize(change: Change, allowTitle: boolean): Projection | null {
  boundedId(change.externalEventId);
  validateInstant(change.sourceUpdatedAt);
  const ticks = change.sourceSubmillisecondTicks ?? 0;
  if (!Number.isInteger(ticks) || ticks < 0 || ticks > 9999) throw new ConvexError("INVALID_OUTLOOK_EVENT");
  if (change.kind === "removed") return null;
  if (change.seriesId !== undefined) boundedId(change.seriesId);
  if (change.title !== undefined && (!allowTitle || change.title.length > 512)) throw new ConvexError("INVALID_OUTLOOK_METADATA");
  const clock = zonedClock(change.timezone);
  const allDay = change.kind === "all_day";
  const startAt = allDay ? clock.at(change.startDate, 0) : change.startAt;
  const endAt = allDay ? clock.at(change.endDate, 0) : change.endAt;
  validateInstant(startAt);
  validateInstant(endAt);
  const localDate = clock.date(startAt);
  if (endAt <= startAt || (allDay && (localDate !== change.startDate || clock.date(endAt) !== change.endDate))) {
    throw new ConvexError("INVALID_OUTLOOK_INTERVAL");
  }
  return { ...overlapFields({ startAt, endAt }), startAt, endAt, localDate, endLocalDate: allDay ? change.endDate : undefined,
    allDay, timezone: clock.timezone, title: change.title, seriesId: change.seriesId, availability: change.availability };
}

async function cacheMarker(db: DatabaseWriter, row: Doc<"calendarEvents">) {
  const markerId = db.normalizeId("outlookEventVersions", row.publicId);
  const marker = markerId && await db.get("outlookEventVersions", markerId);
  if (!marker || row.provider !== "outlook" || marker.eventId !== row._id || marker.workspaceId !== row.workspaceId ||
      marker.connectionId !== row.connectionId || marker.externalEventId !== row.externalEventId) {
    throw new ConvexError("OUTLOOK_CACHE_RECONCILIATION_REQUIRED");
  }
  return marker;
}

async function ensureMappedCache(db: DatabaseWriter, scope: Scope, externalEventId: string) {
  // Older cache rows had no source calendar. Never adopt or duplicate an ambiguous row.
  const existing = await db.query("calendarEvents").withIndex("by_workspace_connection_external_id", q => q
    .eq("workspaceId", scope.workspaceId).eq("connectionId", scope.connectionId).eq("externalEventId", externalEventId)).take(65);
  // A connection can select up to 64 calendars.
  if (existing.length > 64) throw new ConvexError("OUTLOOK_CACHE_RECONCILIATION_REQUIRED");
  for (const row of existing) {
    if ((await cacheMarker(db, row)).calendarId === scope.calendarId) {
      throw new ConvexError("OUTLOOK_CACHE_RECONCILIATION_REQUIRED");
    }
  }
}

function sourceMarker(db: DatabaseWriter, scope: Scope, externalEventId: string) {
  return db.query("outlookEventVersions").withIndex("by_workspace_connection_calendar_event", q => q
    .eq("workspaceId", scope.workspaceId).eq("connectionId", scope.connectionId)
    .eq("calendarId", scope.calendarId).eq("externalEventId", externalEventId)).unique();
}

export async function applyOutlookChange(db: DatabaseWriter, scope: Scope, change: Change, allowTitle: boolean,
  now: number, snapshotWindow?: Interval) {
  const projection = normalize(change, allowTitle);
  const marker = await sourceMarker(db, scope, change.externalEventId);
  const event = marker?.eventId ? await db.get("calendarEvents", marker.eventId) : null;
  // Previous versions only stored whole milliseconds. Compare the remainder
  // separately so a modern UTC timestamp never exceeds integer precision.
  const order = marker && (change.sourceUpdatedAt - marker.sourceUpdatedAt ||
    (change.sourceSubmillisecondTicks ?? 0) - (marker.sourceSubmillisecondTicks ?? 0));
  if (marker?.eventId && (!event || event.workspaceId !== scope.workspaceId || event.connectionId !== scope.connectionId ||
      event.provider !== "outlook" || event.externalEventId !== change.externalEventId || event.publicId !== marker._id)) {
    throw new ConvexError("OUTLOOK_CACHE_RECONCILIATION_REQUIRED");
  }
  if (snapshotWindow) {
    // An explicit newer version can move this mapped meeting into the selected window.
    if (!projection || !overlaps(projection, snapshotWindow)) {
      throw new ConvexError("OUTLOOK_SNAPSHOT_AMBIGUOUS");
    }
    // Ignoring an obsolete row would let a stale snapshot infer other events' absence.
    if (order !== null && (order < 0 || (order === 0 && !event))) {
      throw new ConvexError("OUTLOOK_SOURCE_VERSION_CONFLICT");
    }
  }
  if (order !== null && order < 0) return false;
  if (order === 0) {
    if (!event) return false; // Removals win equal-version ties.
    if (projection) {
      if (Object.entries(projection).some(([key, value]) => event[key as keyof Projection] !== value)) {
        throw new ConvexError("OUTLOOK_SOURCE_VERSION_CONFLICT");
      }
      if (event.deletedAt === undefined) return false;
      // A fresh view can omit an active event without deleting that source version.
    }
  }
  if (!event) await ensureMappedCache(db, scope, change.externalEventId);
  const markerId = marker?._id ?? await db.insert("outlookEventVersions", { ...scope,
    externalEventId: change.externalEventId, sourceUpdatedAt: change.sourceUpdatedAt });
  let eventId = event?._id;
  if (!projection) {
    if (event) await db.delete("calendarEvents", event._id);
    eventId = undefined;
  } else if (event) {
    await db.patch("calendarEvents", event._id, { ...projection, deletedAt: undefined, lastSeenAt: now, updatedAt: now,
      revision: event.revision + 1 });
  } else {
    eventId = await db.insert("calendarEvents", { ...projection, workspaceId: scope.workspaceId, connectionId: scope.connectionId,
      externalEventId: change.externalEventId, provider: "outlook", publicId: markerId, createdAt: now, updatedAt: now,
      lastSeenAt: now, revision: 1 });
  }
  await db.patch("outlookEventVersions", markerId, { sourceUpdatedAt: change.sourceUpdatedAt,
    sourceSubmillisecondTicks: change.sourceSubmillisecondTicks, eventId });
  return true;
}

export async function replaceOutlookView(db: DatabaseWriter, scope: Scope, window: Interval,
  changes: Exclude<Change, { kind: "removed" }>[], allowTitle: boolean, now: number) {
  const rows = await calendarRowsInRange(db, scope.workspaceId, window);
  const present = new Set(changes.map(change => change.externalEventId));
  const absent = [];
  for (const row of rows) {
    if (row.connectionId !== scope.connectionId) continue;
    if ((await cacheMarker(db, row)).calendarId !== scope.calendarId) continue;
    if (row.deletedAt !== undefined || present.has(row.externalEventId)) continue;
    // Removing a straddling interval would also hide time outside this snapshot.
    if (row.startAt < window.startAt || row.endAt > window.endAt) throw new ConvexError("OUTLOOK_SNAPSHOT_AMBIGUOUS");
    if ((await sourceMarker(db, scope, row.externalEventId))?.eventId !== row._id) {
      throw new ConvexError("OUTLOOK_CACHE_RECONCILIATION_REQUIRED");
    }
    absent.push(row);
  }
  let applied = 0;
  for (const change of changes) {
    if (await applyOutlookChange(db, scope, change, allowTitle, now, window)) applied++;
  }
  for (const event of absent) {
    await db.patch(event._id, { deletedAt: now, revision: event.revision + 1, updatedAt: now });
  }
  return applied + absent.length;
}
