import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { ownsOutlookReplacement, retryState, sameWindow, validateWindow } from "../integrationSync";
import { preferenceRow, visiblePreferences } from "./calendarStore";
import { calendarRange, zonedClock } from "./calendarTime";
import { canInspectOutlook } from "./connectionPolicy";
import { requireExpectedRevision } from "./operations";
import { graphCursorKind, validGraphCalendarId } from "./outlookDelta";
import { authorize } from "./access";
import { cancelPendingJob, createRefreshCheckpoint, nextUsageCheck, prepareCadenceEdit, scheduleCadenceWake, stopCadence, type Cadence } from "./integrationCadenceJobs";

type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;
type Window = NonNullable<Checkpoint["outlookWindow"]>;
type CalendarRow = {
  calendarId: string; checkpointRevision: number; refreshState: "ready" | "queued" | "deferred" | "exhausted" | "unavailable";
  recovery: boolean; retryAt: number | null; checkpointPublicId?: string; savedWindow?: Checkpoint["outlookWindow"];
  hasMore?: true; lastRefreshFailed?: true; nextWindow?: Window; canAdvanceWindow?: true; advanceAvailableAt?: number;
  cadence?: Pick<Cadence, "revision" | "intervalHours" | "nextAt" | "stopReason" | "usageDeferred">;
};

function checkpointFor(db: DatabaseReader, connection: Connection, calendarId: string) {
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q.eq("workspaceId", connection.workspaceId)
    .eq("connectionId", connection._id).eq("stream", "calendar_events:" + calendarId)).unique();
}

async function ownerWeek(db: DatabaseReader, connection: Connection, now: number) {
  const preferences = await preferenceRow(db, connection.workspaceId, connection.userId);
  const clock = zonedClock(visiblePreferences(preferences).timezone);
  const date = clock.date(now);
  return { window: calendarRange(date, 7, clock), nextMidnight: calendarRange(date, 1, clock).endAt };
}

async function calendarStatus(db: DatabaseReader, connection: Connection, calendarId: string, row: Checkpoint | null,
  now: number, current: Awaited<ReturnType<typeof ownerWeek>>) {
  const status: CalendarRow = { calendarId, checkpointRevision: row?.revision ?? 0, recovery: row?.outlookRecoveryOwnerId !== undefined,
    retryAt: row?.retryAt ?? null, refreshState: "unavailable", ...(row && { checkpointPublicId: row.publicId }) };
  const cadence = row?.outlookCadence;
  if (cadence) status.cadence = { revision: cadence.revision, intervalHours: 0, ...(cadence.stopReason && { stopReason: cadence.stopReason }) };
  try {
    if (row?.outlookWindow) {
      validateWindow(row.outlookWindow);
      status.savedWindow = row.outlookWindow;
    }
    if (row?.outlookNextWindow) {
      validateWindow(row.outlookNextWindow);
      if (!row.cursor || !status.savedWindow || !ownsOutlookReplacement(row, connection)) return status;
      status.nextWindow = row.outlookNextWindow;
    }
    if (connection.state !== "active" || !validGraphCalendarId(calendarId)) return status;
    if (status.recovery && (!status.savedWindow || !row?.cursor || row.outlookRecoveryOwnerId !== connection.userId)) return status;
    if (row && !row.cursor && !status.savedWindow) return status;
    if (row?.cursor) {
      const kind = graphCursorKind(row.cursor, calendarId);
      if (!status.recovery && kind === "$skiptoken") status.hasMore = true;
    }
  } catch { return status; }
  status.refreshState = retryState(row, now);
  const job = row?.outlookRefreshJob;
  if (status.refreshState === "ready" && job?.connectionRevision === connection.revision && job.checkpointRevision === row?.revision) {
    const task = await db.system.get("_scheduled_functions", job.id);
    if (task?.state.kind === "pending" || task?.state.kind === "inProgress") status.refreshState = "queued";
    else if (!task || task.state.kind !== "success") status.lastRefreshFailed = true;
  }
  if (cadence?.intervalHours && job?.automatic && status.lastRefreshFailed && status.cadence) status.cadence.stopReason = "read_failed";
  if (cadence?.intervalHours && cadence.wakeJobId && cadence.ownerId === connection.userId &&
      cadence.connectionRevision === connection.revision && status.refreshState !== "exhausted" && !(job?.automatic && status.lastRefreshFailed)) {
    const wake = await db.system.get("_scheduled_functions", cadence.wakeJobId);
    if (wake?.state.kind === "pending" || wake?.state.kind === "inProgress") {
      status.cadence = { revision: cadence.revision, intervalHours: cadence.intervalHours, nextAt: cadence.nextAt,
        ...(cadence.usageDeferred && { usageDeferred: true }) };
    }
  }
  if ((status.refreshState === "ready" || status.refreshState === "deferred") && row?.cursor && row.lastSuccessAt !== undefined && status.savedWindow &&
      !status.hasMore && !status.recovery && !row.outlookPartialOwnerId && !status.nextWindow) {
    const nextDistinctWeekAt = sameWindow(current.window, status.savedWindow) ? current.nextMidnight : now;
    const availableAt = Math.max(nextDistinctWeekAt, status.retryAt ?? now);
    if (availableAt > now) status.advanceAvailableAt = availableAt;
    else status.canAdvanceWindow = true;
  }
  return status;
}

export async function listOutlookCalendars(db: DatabaseReader, connection: Connection, now: number) {
  if (!await canInspectOutlook(db, connection)) return [];
  const current = await ownerWeek(db, connection, now);
  return Promise.all(connection.scopeIds.map(async calendarId =>
    calendarStatus(db, connection, calendarId, await checkpointFor(db, connection, calendarId), now, current)));
}

export async function cancelPendingOutlookWindow(ctx: MutationCtx, connection: Connection, calendarId: string,
  expectedCheckpointRevision: number, now: number) {
  const row = await checkpointFor(ctx.db, connection, calendarId);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  if (!row?.outlookNextWindow || !ownsOutlookReplacement(row, connection)) throw new ConvexError("OUTLOOK_WINDOW_CHANGE_UNAVAILABLE");
  const current = await ownerWeek(ctx.db, connection, now);
  if (row.outlookCadence?.intervalHours) {
    const status = await calendarStatus(ctx.db, connection, calendarId, row, now, current);
    if (!status.cadence?.intervalHours) await stopCadence(ctx, "outlook", row, { fenceRead: false, stopReason: status.cadence?.stopReason });
  }
  const job = row.outlookRefreshJob;
  if (job?.checkpointRevision === row.revision && job.connectionRevision === connection.revision) {
    await cancelPendingJob(ctx, job.id);
  }
  // A running GET can finish later. Its obsolete revision fences the response
  // even if the owner immediately requests the exact same target dates again.
  await ctx.db.patch(row._id, { revision: row.revision + 1, updatedAt: now, outlookKeepUntil: current.nextMidnight,
    outlookNextWindow: undefined, outlookPartialOwnerId: undefined, outlookRefreshJob: undefined });
}

export async function queueOutlookRefresh(ctx: MutationCtx, connection: Connection, calendarId: string, expectedCheckpointRevision: number,
  now: number, advanceWindow?: true) {
  const { db } = ctx;
  const row = await checkpointFor(db, connection, calendarId);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  const current = await ownerWeek(db, connection, now);
  const status = await calendarStatus(db, connection, calendarId, row, now, current);
  if (row?.outlookCadence?.intervalHours && !status.cadence?.intervalHours) {
    // An action can fail before recording its outcome. Retire its recurrence
    // before an owner request replaces the only persisted reference to that job.
    await stopCadence(ctx, "outlook", row, { fenceRead: false, stopReason: status.cadence?.stopReason });
  }
  if (advanceWindow && !status.canAdvanceWindow && !sameWindow(status.nextWindow, current.window)) {
    throw new ConvexError("OUTLOOK_REFRESH_UNAVAILABLE");
  }
  if (status.refreshState === "queued") {
    if (row?.outlookRefreshJob?.automatic) {
      // Once the owner requests this same page explicitly it can finish even if the cadence stops.
      const { id, connectionRevision, checkpointRevision } = row.outlookRefreshJob;
      await db.patch(row._id, { outlookRefreshJob: { id, connectionRevision, checkpointRevision } });
    }
    return;
  }
  if (status.refreshState !== "ready") throw new ConvexError("OUTLOOK_REFRESH_UNAVAILABLE");
  await enqueueOutlookPage(ctx, connection, calendarId, row, current.window, now, advanceWindow ? current.window : status.nextWindow);
}

async function enqueueOutlookPage(ctx: MutationCtx, connection: Connection, calendarId: string, row: Checkpoint | null,
  currentWeek: Window, now: number, nextWindow?: Window, automatic?: true) {
  const expectedCheckpointRevision = row?.revision ?? 0;
  const viewWindow = nextWindow ?? (row ? row.outlookWindow : currentWeek);
  const snapshot = row?.outlookRecoveryOwnerId !== undefined || nextWindow !== undefined;
  const id = await ctx.scheduler.runAfter(0, snapshot ? internal.outlookPoll.recover : internal.outlookPoll.poll, {
    workspaceId: connection.workspaceId, connectionId: connection._id, calendarId, accountId: connection.accountId,
    expectedConnectionRevision: connection.revision, expectedCheckpointRevision, ...(viewWindow && { viewWindow }),
  });
  const outlookRefreshJob = { id, connectionRevision: connection.revision, checkpointRevision: expectedCheckpointRevision, automatic };
  if (row) await ctx.db.patch(row._id, { outlookRefreshJob, ...(nextWindow && { outlookNextWindow: nextWindow, outlookPartialOwnerId: connection.userId }) });
  else await createRefreshCheckpoint(ctx, connection, "calendar_events:" + calendarId, now,
    { outlookWindow: viewWindow, outlookPartialOwnerId: connection.userId, outlookRefreshJob });
}

// One cycle queues at most one page or one bounded replacement. Continuations
// wait for the owner's interval, so a busy source cannot create an unbounded chain.
async function queueCadenceCycle(ctx: MutationCtx, connection: Connection, calendarId: string, row: Checkpoint | null,
  status: CalendarRow, currentWeek: Window, now: number) {
  if (status.refreshState !== "ready") return;
  const allowAdvance = !row?.outlookKeepUntil || row.outlookKeepUntil <= now;
  const nextWindow = allowAdvance && status.canAdvanceWindow ? currentWeek : status.nextWindow;
  await enqueueOutlookPage(ctx, connection, calendarId, row, currentWeek, now, nextWindow, true);
}

export async function setCalendarCadence(ctx: MutationCtx, connection: Connection, calendarId: string, expectedCheckpointRevision: number,
  expectedCadenceRevision: number, intervalHours: Cadence["intervalHours"], now: number) {
  let row = await checkpointFor(ctx.db, connection, calendarId);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  const prior = row?.outlookCadence;
  requireExpectedRevision(expectedCadenceRevision, prior?.revision ?? 0);
  if (!intervalHours) {
    if (row) await stopCadence(ctx, "outlook", row, { fenceRead: true });
    return;
  }
  const current = await ownerWeek(ctx.db, connection, now);
  const status = await calendarStatus(ctx.db, connection, calendarId, row, now, current);
  if (status.refreshState === "exhausted" || status.refreshState === "unavailable") throw new ConvexError("OUTLOOK_REFRESH_UNAVAILABLE");
  if (status.cadence?.intervalHours === intervalHours) return;
  const cadence = { revision: expectedCadenceRevision + 1, intervalHours, connectionRevision: connection.revision,
    ownerId: connection.userId };
  const heldUntil = await prepareCadenceEdit(ctx, connection, prior, status.cadence, now, row?.retryAt);
  if (heldUntil !== undefined) {
    const id = row?._id ?? await createRefreshCheckpoint(ctx, connection, "calendar_events:" + calendarId, now,
      { outlookWindow: current.window, outlookPartialOwnerId: connection.userId });
    if (prior?.intervalHours && status.cadence?.stopReason === "read_failed") {
      await ctx.db.patch(id, { outlookRefreshJob: undefined });
    }
    await scheduleCadenceWake(ctx, "outlook", id, { ...cadence, usageDeferred: true }, heldUntil);
    return;
  }
  if (!status.cadence?.intervalHours) await queueCadenceCycle(ctx, connection, calendarId, row, status, current.window, now);
  row ??= await checkpointFor(ctx.db, connection, calendarId);
  if (!row) throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  const nextAt = status.refreshState === "deferred" && !status.cadence?.intervalHours ? status.retryAt! :
    Math.max(status.retryAt ?? 0, now + intervalHours * 3_600_000);
  await scheduleCadenceWake(ctx, "outlook", row._id, cadence, nextAt);
}

export async function wakeCalendarCadence(ctx: MutationCtx, checkpointId: Id<"syncCheckpoints">, revision: number, dueAt: number) {
  const row = await ctx.db.get("syncCheckpoints", checkpointId);
  const cadence = row?.outlookCadence, now = Date.now();
  if (!row || !cadence?.intervalHours || cadence.revision !== revision || cadence.nextAt !== dueAt || now < dueAt) return;
  const connection = await ctx.db.get("integrationConnections", row.connectionId);
  const calendarId = row.stream.slice("calendar_events:".length);
  if (!connection || connection.workspaceId !== row.workspaceId || connection.userId !== cadence.ownerId ||
      connection.revision !== cadence.connectionRevision || connection.state !== "active" || !row.stream.startsWith("calendar_events:") ||
      !connection.scopeIds.includes(calendarId) || !await canInspectOutlook(ctx.db, connection)) {
    await stopCadence(ctx, "outlook", row, { fenceRead: true, fromWake: true });
    return;
  }
  try {
    await authorize(ctx.db, row.workspaceId, cadence.ownerId, "manage");
  } catch (error) {
    if (!(error instanceof ConvexError)) throw error;
    await stopCadence(ctx, "outlook", row, { fenceRead: true, fromWake: true });
    return;
  }
  const current = await ownerWeek(ctx.db, connection, now);
  const status = await calendarStatus(ctx.db, connection, calendarId, row, now, current);
  if (status.refreshState === "unavailable" || status.refreshState === "exhausted" || (status.lastRefreshFailed && row.outlookRefreshJob?.automatic)) {
    await stopCadence(ctx, "outlook", row, { fenceRead: true, fromWake: true, stopReason: status.cadence?.stopReason });
    return;
  }
  const heldUntil = nextUsageCheck(now, row.retryAt);
  if (heldUntil === undefined) await queueCadenceCycle(ctx, connection, calendarId, row, status, current.window, now);
  await scheduleCadenceWake(ctx, "outlook", row._id, { ...cadence, usageDeferred: heldUntil === undefined ? undefined : true },
    heldUntil ?? Math.max(status.retryAt ?? 0, now + cadence.intervalHours * 3_600_000));
}

export async function stopConnectionCadences(ctx: MutationCtx, connection: Connection) {
  if (connection.provider !== "outlook") return;
  // A changed connection revision also fences any historical, deselected stream.
  const rows = await Promise.all(connection.scopeIds.slice(0, 64).map(id => checkpointFor(ctx.db, connection, id)));
  for (const row of rows) if (row?.outlookCadence?.intervalHours) await stopCadence(ctx, "outlook", row, { fenceRead: true });
}
