import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { overlapFields } from "./calendarOverlap";
import { zonedClock, type Interval } from "./calendarTime";
import { validGrantedScopes } from "./connectionPolicy";
import { sha256 } from "./operations";

/** Storing a calendar feed's instances and keeping its 15-minute schedule. */

export const feedStream = "ical:feed";
export const intervalMs = 15 * 60_000;
/** How far back and ahead a feed is read. */
export const windowBackMs = 14 * 86_400_000;
export const windowAheadMs = 180 * 86_400_000;
/** A repeated refresh-now inside this window reads nothing new. */
export const refreshNowSpacingMs = 60_000;
const maxStoredRows = 6000;

const availability = v.union(v.literal("free"), v.literal("tentative"), v.literal("busy"));
const identity = { externalEventId: v.string(), seriesId: v.optional(v.string()), timezone: v.string(),
  title: v.optional(v.string()), availability };
export const feedInstance = v.union(
  v.object({ kind: v.literal("timed"), ...identity, startAt: v.number(), endAt: v.number() }),
  v.object({ kind: v.literal("all_day"), ...identity, startDate: v.string(), endDate: v.string() }),
);
export type StoredInstance = Infer<typeof feedInstance>;

type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;
type Feed = NonNullable<Checkpoint["icalFeed"]>;

/** A feed connection that may be read now: active, owned, consented and still holding its sealed address. */
export async function readableFeed(db: DatabaseReader, connection: Connection | null) {
  if (!connection || connection.provider !== "ical" || connection.state !== "active" || !connection.secretRef ||
      !validGrantedScopes("ical", connection.requestedScopes, connection.grantedScopes)) return false;
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
  return secret?._id === connection.secretRef ? secret : false;
}

export function feedCheckpoint(db: DatabaseReader, connection: Connection) {
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
    q.eq("workspaceId", connection.workspaceId).eq("connectionId", connection._id).eq("stream", feedStream)).unique();
}

async function cancel(ctx: MutationCtx, jobId?: Id<"_scheduled_functions">) {
  if (!jobId) return;
  const job = await ctx.db.system.get("_scheduled_functions", jobId);
  if (job?.state.kind === "pending") await ctx.scheduler.cancel(jobId);
}

/** Schedules the feed's next read at `at`, replacing any pending one. Creates the checkpoint on first use. */
export async function scheduleFeedRead(ctx: MutationCtx, connection: Connection, at: number, fields: Partial<Feed> = {},
  checkpoint?: Checkpoint) {
  const now = Date.now();
  // Scheduled reads have already loaded this checkpoint in the same transaction.
  let row = checkpoint ?? await feedCheckpoint(ctx.db, connection);
  if (!row) {
    const id = await ctx.db.insert("syncCheckpoints", { workspaceId: connection.workspaceId, connectionId: connection._id,
      stream: feedStream, revision: 0, publicId: crypto.randomUUID(), createdAt: now, updatedAt: now });
    row = (await ctx.db.get(id))!;
  }
  await cancel(ctx, row.icalFeed?.jobId);
  const jobId = await ctx.scheduler.runAt(at, internal.calendarFeedSync.run, { checkpointId: row._id, connectionRevision: connection.revision });
  await ctx.db.patch(row._id, { icalFeed: { ...row.icalFeed, ...fields, connectionRevision: connection.revision, jobId, nextAt: at },
    updatedAt: now });
  return row._id;
}

/** Stops a feed's schedule when its connection is paused or disconnected. */
export async function stopFeedReads(ctx: MutationCtx, connection: Connection) {
  if (connection.provider !== "ical") return;
  const row = await feedCheckpoint(ctx.db, connection);
  if (!row?.icalFeed) return;
  await cancel(ctx, row.icalFeed.jobId);
  await ctx.db.patch(row._id, { icalFeed: { ...row.icalFeed, jobId: undefined, nextAt: undefined } });
}

function projection(instance: StoredInstance) {
  const clock = zonedClock(instance.timezone);
  const allDay = instance.kind === "all_day";
  const startAt = allDay ? clock.at(instance.startDate, 0) : instance.startAt;
  const endAt = allDay ? clock.at(instance.endDate, 0) : instance.endAt;
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) throw new ConvexError("INVALID_FEED_EVENT");
  return { ...overlapFields({ startAt, endAt }), startAt, endAt, allDay, timezone: clock.timezone,
    localDate: allDay ? instance.startDate : clock.date(startAt), endLocalDate: allDay ? instance.endDate : undefined,
    title: instance.title, seriesId: instance.seriesId, availability: instance.availability };
}

const compared = ["startAt", "endAt", "allDay", "timezone", "localDate", "endLocalDate", "title", "seriesId", "availability"] as const;

// The external ID is a hash of the event and recurrence identity. Moving a meeting
// keeps it in the same indexed range. Hash empty ranges too so the last deletion is seen.
const prefixes = "0123456789abcdef";

export async function applyFeedInstances(ctx: MutationCtx, connection: Connection, window: Interval,
  instances: StoredInstance[], previous?: string[]) {
  const buckets = Array.from(prefixes, () => [] as StoredInstance[]);
  const seen = new Set<string>();
  for (const instance of instances) {
    if (!/^ical-[0-9a-f]{48}$/.test(instance.externalEventId) || seen.has(instance.externalEventId)) throw new ConvexError("INVALID_FEED_EVENT");
    if (instance.title !== undefined && instance.title.length > 1024) throw new ConvexError("INVALID_FEED_EVENT");
    seen.add(instance.externalEventId);
    buckets[prefixes.indexOf(instance.externalEventId[5])].push(instance);
  }
  const encoder = new TextEncoder();
  const bucketHashes = await Promise.all(buckets.map(async bucket => {
    // Feeds may return simultaneous events in a different order. Keep 128 bits per range.
    bucket.sort((a, b) => a.externalEventId < b.externalEventId ? -1 : 1);
    return (await sha256(encoder.encode(JSON.stringify(bucket)))).slice(0, 32);
  }));
  const changed = buckets.map((_, i) => i).filter(i => previous?.[i] !== bucketHashes[i]);
  const { db } = ctx;
  const now = Date.now();
  // First sync and connection changes reconcile the entire feed. Subsequent updates
  // read only the changed ranges, including any old rows that need to be removed.
  const existing = changed.length === buckets.length
    ? await db.query("calendarEvents").withIndex("by_workspace_connection_external_id", q =>
      q.eq("workspaceId", connection.workspaceId).eq("connectionId", connection._id)).take(maxStoredRows)
    : (await Promise.all(changed.map(i => {
      const prefix = "ical-" + prefixes[i];
      return db.query("calendarEvents").withIndex("by_workspace_connection_external_id", q =>
        q.eq("workspaceId", connection.workspaceId).eq("connectionId", connection._id)
          .gte("externalEventId", prefix).lt("externalEventId", prefix + "g")).take(maxStoredRows);
    }))).flat();
  const byId = new Map(existing.map(row => [row.externalEventId, row]));
  let written = 0;
  for (const instance of changed.flatMap(i => buckets[i])) {
    const fields = projection(instance);
    const row = byId.get(instance.externalEventId);
    if (!row) {
      await db.insert("calendarEvents", { workspaceId: connection.workspaceId, connectionId: connection._id, provider: "ical",
        externalEventId: instance.externalEventId, ...fields, lastSeenAt: now, publicId: crypto.randomUUID(),
        createdAt: now, updatedAt: now, revision: 1 });
      written++;
    } else if (row.deletedAt !== undefined || compared.some(key => row[key] !== fields[key])) {
      await db.patch(row._id, { ...fields, deletedAt: undefined, lastSeenAt: now, updatedAt: now, revision: row.revision + 1 });
      written++;
    }
  }
  for (const row of existing) {
    if (seen.has(row.externalEventId) || row.deletedAt !== undefined || row.endAt <= window.startAt || row.startAt >= window.endAt) continue;
    await db.patch(row._id, { deletedAt: now, updatedAt: now, revision: row.revision + 1 });
    written++;
  }
  return { written, bucketHashes };
}
