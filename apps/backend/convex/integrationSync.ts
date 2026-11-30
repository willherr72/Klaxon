import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type DatabaseReader, type DatabaseWriter, type MutationCtx } from "./_generated/server";
import { authorize } from "./model/access";
import { savedOutlookReadFailed } from "./model/calendarStore";
import { validateInstant } from "./model/calendarTime";
import { validGrantedScopes } from "./model/connectionPolicy";
import { outlookWindow } from "./model/integrations";
import { requireExpectedRevision } from "./model/operations";
import { cancelPendingJob, nextUsageCheck, queuedUsageCheck, scheduleCadenceWake, stopCadence } from "./model/integrationCadenceJobs";

// Each provider resumes independently for each resource the owner selected.
const streamProvider = { assigned_issues: "linear", calendar_events: "outlook", pull_requests: "github" } as const;
const scope = v.object({
  workspaceId: v.id("workspaces"), connectionId: v.id("integrationConnections"), expectedConnectionRevision: v.number(),
  stream: v.union(v.literal("assigned_issues"), v.literal("calendar_events"), v.literal("pull_requests")), scopeId: v.string(),
});
const change = { ...scope.fields, expectedCheckpointRevision: v.number() };
export const syncFailure = v.union(
  v.object({ kind: v.literal("rate_limited"), retryAfterMs: v.optional(v.number()) }),
  v.object({ kind: v.literal("transient") }),
  v.object({ kind: v.literal("unauthorized") }),
);
const outcome = v.union(v.object({ kind: v.literal("success"), cursor: v.union(v.string(), v.null()) }), syncFailure);
const maximumFailures = 5;
export const maximumAutomaticDelayMs = 24 * 60 * 60_000;

export async function checkpoint(db: DatabaseReader, args: Infer<typeof scope>) {
  const connection = await db.get("integrationConnections", args.connectionId);
  if (!connection || connection.workspaceId !== args.workspaceId || connection.state !== "active" ||
      streamProvider[args.stream] !== connection.provider ||
      !args.scopeId || !connection.scopeIds.includes(args.scopeId) ||
      !validGrantedScopes(connection.provider, connection.requestedScopes, connection.grantedScopes)) {
    throw new ConvexError("INTEGRATION_UNAVAILABLE");
  }
  await authorize(db, args.workspaceId, connection.userId, "manage");
  requireExpectedRevision(args.expectedConnectionRevision, connection.revision);
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", args.connectionId)).unique();
  if (!secret || connection.secretRef !== secret._id) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  const stream = args.stream + ":" + args.scopeId;
  const row = await db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
    q.eq("workspaceId", args.workspaceId).eq("connectionId", args.connectionId).eq("stream", stream)).unique();
  return { connection, secret, stream, row };
}

export function retryState(row: Doc<"syncCheckpoints"> | null, now: number) {
  if ((row?.consecutiveFailures ?? 0) >= maximumFailures) return "exhausted";
  if (row?.retryAt !== undefined && row.retryAt > now) return "deferred";
  return "ready";
}

function requireRetryBudget(row: Doc<"syncCheckpoints"> | null, now: number) {
  const state = retryState(row, now);
  if (state === "exhausted") throw new ConvexError("SYNC_EXHAUSTED");
  if (state === "deferred") throw new ConvexError("SYNC_DEFERRED");
}

export function checkpointHealth(row: Doc<"syncCheckpoints"> | null, now: number) {
  const budget = retryState(row, now);
  const expired = row?.outlookRecoveryOwnerId !== undefined;
  return { state: expired ? "resync_required" as const : budget, retryAt: row?.retryAt ?? null,
    ...(expired && budget === "exhausted" ? { retryExhausted: true as const } : {}) };
}

export const read = internalQuery({
  args: scope.fields,
  handler: async ({ db }, args) => {
    const { row } = await checkpoint(db, args);
    const provider = streamProvider[args.stream];
    return { revision: row?.revision ?? 0, cursor: row?.cursor ?? null, ...checkpointHealth(row, Date.now()),
      ...queuedUsageCheck(row, provider, args.expectedConnectionRevision),
      ...(row?.outlookWindow && { outlookWindow: row.outlookWindow }),
      ...(row?.outlookNextWindow && { outlookNextWindow: row.outlookNextWindow }) };
  },
});

// Race an explicit owner refresh transactionally. A promoted job keeps its original ID
// and proceeds; a deferred job releases the slot so a later owner refresh queues a new read.
export const deferQueuedRead = internalMutation({
  args: { checkpointId: v.id("syncCheckpoints"), jobId: v.id("_scheduled_functions"), expectedCheckpointRevision: v.number() },
  handler: async (ctx, { checkpointId, jobId, expectedCheckpointRevision }): Promise<number | null> => {
    const row = await ctx.db.get("syncCheckpoints", checkpointId);
    requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? -1);
    const provider = row?.stream.startsWith("assigned_issues:") ? "linear" : "outlook";
    const readField = provider === "linear" ? "linearRefreshJob" : "outlookRefreshJob";
    const read = row?.[readField];
    if (!row || read?.id !== jobId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
    if (!read.automatic) return null;
    const cadence = provider === "linear" ? row.linearCadence : row.outlookCadence;
    if (!cadence?.intervalHours || cadence.connectionRevision !== read.connectionRevision) throw new ConvexError("INTEGRATION_UNAVAILABLE");
    // A cadence edit or due wake may already have published the deferral.
    // Releasing this older page should neither fetch early nor move the promised check.
    if (cadence.usageDeferred && cadence.nextAt !== undefined) {
      await ctx.db.patch(row._id, { [readField]: undefined });
      return cadence.nextAt;
    }
    const nextAt = nextUsageCheck(Date.now(), row.retryAt);
    if (nextAt === undefined) return null;
    await ctx.db.patch(row._id, { [readField]: undefined });
    await cancelPendingJob(ctx, cadence.wakeJobId);
    await scheduleCadenceWake(ctx, provider, row._id, { ...cadence, usageDeferred: true }, nextAt);
    return nextAt;
  },
});

// A refresh token belongs to the whole connection. Keep a waiting team's single
// scheduled read, including whether the owner promoted it, without spending a page retry.
export const rescheduleLinearPoll = internalMutation({
  args: { workspaceId: v.id("workspaces"), connectionId: v.id("integrationConnections"),
    expectedConnectionRevision: v.number(), expectedCheckpointRevision: v.number(), teamId: v.string(), retryAt: v.number() },
  handler: async (ctx, { retryAt, ...scope }): Promise<void> => {
    const { row } = await checkpoint(ctx.db, { ...scope, stream: "assigned_issues", scopeId: scope.teamId });
    const job = row?.linearRefreshJob;
    if (!row || !job || row.revision !== scope.expectedCheckpointRevision ||
        job.checkpointRevision !== row.revision || job.connectionRevision !== scope.expectedConnectionRevision) return;
    const task = await ctx.db.system.get("_scheduled_functions", job.id);
    if (task?.state.kind === "pending") {
      if (task.scheduledTime === retryAt) return;
      await ctx.scheduler.cancel(job.id);
    }
    const id = await ctx.scheduler.runAt(retryAt, internal.linearPoll.pollAssignedIssues, scope);
    await ctx.db.patch(row._id, { linearRefreshJob: { ...job, id } });
  },
});

type OutlookWindow = Infer<typeof outlookWindow>;

export function sameWindow(a?: OutlookWindow, b?: OutlookWindow) {
  return a?.startAt === b?.startAt && a?.endAt === b?.endAt;
}

export function validateWindow(window: OutlookWindow) {
  validateInstant(window.startAt);
  validateInstant(window.endAt);
  if (window.endAt <= window.startAt || window.endAt - window.startAt > 366 * 86_400_000) {
    throw new ConvexError("INVALID_OUTLOOK_WINDOW");
  }
}

function successFields(cursor: string | null, now: number) {
  if (cursor !== null && (!cursor.length || new TextEncoder().encode(cursor).length > 16_384)) {
    throw new ConvexError("INVALID_SYNC_CURSOR");
  }
  return { cursor: cursor ?? undefined, lastSuccessAt: now, lastError: undefined, lastErrorAt: undefined,
    consecutiveFailures: undefined, retryAt: undefined };
}

export function failureFields(result: Exclude<Infer<typeof outcome>, { kind: "success" }>, previousFailures: number, now: number) {
  const diagnostic = { lastError: { code: result.kind }, lastErrorAt: now };
  if (result.kind === "unauthorized") return { ...diagnostic, consecutiveFailures: undefined, retryAt: undefined };
  const hint = result.kind === "rate_limited" ? result.retryAfterMs ?? 0 : 0;
  if (!Number.isSafeInteger(hint) || hint < 0 || !Number.isSafeInteger(now + hint)) throw new ConvexError("INVALID_RETRY_DELAY");
  const failures = previousFailures + 1;
  if (failures >= maximumFailures || hint > maximumAutomaticDelayMs) {
    // A manual restart may not shorten a provider's explicit Retry-After, even after automatic retries stop.
    return { ...diagnostic, consecutiveFailures: maximumFailures, retryAt: hint ? now + hint : undefined };
  }
  return { ...diagnostic, consecutiveFailures: failures, retryAt: now + Math.max(30_000 * 2 ** (failures - 1), hint) };
}

const recordArgs = v.object({ ...change, outcome, expectedSecretRevision: v.optional(v.number()),
  outlookWindow: v.optional(outlookWindow), outlookNextWindow: v.optional(outlookWindow) });

function linearScanAfterPage(previous: Doc<"syncCheckpoints">["linearScan"], connectionRevision: number,
  requestCursor: string | null | undefined, nextCursor: string | null, now: number) {
  const current = previous?.connectionRevision === connectionRevision ? previous : undefined;
  const verified = requestCursor === null || (requestCursor !== undefined && current?.inProgress === true);
  const inProgress = verified && nextCursor !== null;
  const lastCompleteAt = verified && nextCursor === null ? now : current?.lastCompleteAt;
  return inProgress || lastCompleteAt !== undefined ? { connectionRevision, inProgress, lastCompleteAt } : undefined;
}

// Only the Linear page transaction supplies the exact cursor used to obtain its response.
export async function recordCheckpoint(ctx: MutationCtx, args: Infer<typeof recordArgs>, linearRequestCursor?: string | null) {
  const { db } = ctx;
  const { row, connection, secret, stream } = await checkpoint(db, args);
  if (args.expectedSecretRevision !== undefined && args.expectedSecretRevision !== secret.revision) {
    throw new ConvexError("INTEGRATION_SECRET_CHANGED");
  }
  const now = Date.now(), currentRevision = row?.revision ?? 0;
  if (linearRequestCursor !== undefined && (currentRevision !== args.expectedCheckpointRevision || (row?.cursor ?? null) !== linearRequestCursor)) {
    throw new ConvexError("LINEAR_CHECKPOINT_CONFLICT");
  }
  requireExpectedRevision(args.expectedCheckpointRevision, currentRevision);
  requireRetryBudget(row, now);
  if (!sameWindow(args.outlookNextWindow, row?.outlookNextWindow)) throw new ConvexError("OUTLOOK_WINDOW_CONFLICT");
  if (args.outcome.kind === "success" && (row?.outlookRecoveryOwnerId !== undefined || row?.outlookNextWindow)) {
    throw new ConvexError("SYNC_RESYNC_REQUIRED");
  }
  if (args.outlookWindow) {
    validateWindow(args.outlookWindow);
    if (args.stream !== "calendar_events" || (row && !sameWindow(args.outlookWindow, row.outlookWindow))) {
      throw new ConvexError("OUTLOOK_WINDOW_CONFLICT");
    }
  }
  const fields = args.outcome.kind === "success"
    ? { ...successFields(args.outcome.cursor, now), ...(args.stream === "assigned_issues" && {
      linearScan: linearScanAfterPage(row?.linearScan, connection.revision, linearRequestCursor, args.outcome.cursor, now),
    }) }
    : failureFields(args.outcome, row?.consecutiveFailures ?? 0, now);
  const revision = currentRevision + 1;
  if (row) {
    // Failure on a proposed replacement week alone doesn't invalidate the
    // saved week if the owner later cancels the replacement.
    const outlookFailure = args.stream === "calendar_events" && row.outlookWindow && args.outcome.kind !== "success"
      ? { outlookSavedReadFailed: !args.outlookNextWindow || savedOutlookReadFailed(row) } : {};
    await db.patch(row._id, { ...fields, ...outlookFailure, revision, updatedAt: now });
    const provider = streamProvider[args.stream];
    const cadence = provider === "linear" ? row.linearCadence : row.outlookCadence;
    if (provider !== "github" && cadence?.intervalHours && args.outcome.kind !== "success") {
      if (args.outcome.kind === "unauthorized" || (fields.consecutiveFailures ?? 0) >= maximumFailures) {
        await stopCadence(ctx, provider, row, { fenceRead: false });
      } else if (fields.retryAt && cadence.nextAt && fields.retryAt > cadence.nextAt) {
        await cancelPendingJob(ctx, cadence.wakeJobId);
        await scheduleCadenceWake(ctx, provider, row._id, cadence, fields.retryAt);
      }
    }
  } else {
    await db.insert("syncCheckpoints", { ...fields, revision, createdAt: now, updatedAt: now, publicId: crypto.randomUUID(),
      workspaceId: args.workspaceId, connectionId: args.connectionId, stream, outlookWindow: args.outlookWindow,
      outlookPartialOwnerId: args.outlookWindow && args.outcome.kind !== "success" ? connection.userId : undefined });
  }
  if (args.outcome.kind === "unauthorized") {
    await db.patch(connection._id, { state: "reauthorization_required", revision: connection.revision + 1, updatedAt: now });
  }
  return { revision, connection };
}

export const record = internalMutation({
  args: recordArgs,
  handler: async (ctx, args) => {
    const { revision } = await recordCheckpoint(ctx, args);
    return { revision };
  },
});

const outlookCursorScope = v.object({ ...change, stream: v.literal("calendar_events"), accountId: v.string(),
  requestCursor: v.string(), outlookWindow: v.optional(outlookWindow) });

async function outlookCursorCheckpoint(db: DatabaseReader, args: Infer<typeof outlookCursorScope>, now: number) {
  const { connection, row } = await checkpoint(db, args);
  requireExpectedRevision(args.expectedCheckpointRevision, row?.revision ?? 0);
  if (connection.accountId !== args.accountId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  if (!row?.cursor || row.cursor !== args.requestCursor) throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  if (!sameWindow(args.outlookWindow, row.outlookNextWindow ?? row.outlookWindow)) throw new ConvexError("OUTLOOK_WINDOW_CONFLICT");
  if (args.outlookWindow) validateWindow(args.outlookWindow);
  requireRetryBudget(row, now);
  return { connection, row };
}

export const expireOutlookCursor = internalMutation({
  args: outlookCursorScope.fields,
  handler: async ({ db }, args) => {
    const now = Date.now();
    const { connection, row } = await outlookCursorCheckpoint(db, args, now);
    if (row.outlookRecoveryOwnerId !== undefined || row.outlookNextWindow) throw new ConvexError("SYNC_RESYNC_REQUIRED");
    const revision = row.revision + 1;
    await db.patch(row._id, { revision, updatedAt: now, outlookRecoveryOwnerId: connection.userId,
      lastError: { code: "outlook_cursor_expired" }, lastErrorAt: now, retryAt: undefined, consecutiveFailures: undefined });
    return { revision };
  },
});

// Called only inside the transaction that reconciles the complete replacement view.
export async function completeOutlookReplacement(db: DatabaseWriter,
  args: Infer<typeof outlookCursorScope> & { outlookWindow: OutlookWindow; nextCursor: string }) {
  const now = Date.now();
  const { connection, row } = await outlookCursorCheckpoint(db, args, now);
  if (!ownsOutlookReplacement(row, connection) || args.nextCursor === row.cursor || !row.outlookWindow) {
    throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  }
  const revision = row.revision + 1;
  await db.patch(row._id, { ...successFields(args.nextCursor, now), revision, updatedAt: now,
    outlookWindow: args.outlookWindow, outlookNextWindow: undefined, outlookCoverageOwnerId: connection.userId,
    outlookSavedReadFailed: undefined,
    outlookConfirmedConnectionRevision: connection.revision,
    outlookRecoveryOwnerId: undefined, outlookPartialOwnerId: undefined, outlookNextCursorDigests: undefined });
  return { revision };
}

// An owner can move a complete window, or recover an expired one in place.
// The saved cursor continues to belong to the old window until the snapshot commits.
export function ownsOutlookReplacement(row: Doc<"syncCheckpoints">, connection: Doc<"integrationConnections">) {
  return row.outlookNextWindow
    ? row.outlookPartialOwnerId === connection.userId && row.outlookRecoveryOwnerId === undefined
    : row.outlookRecoveryOwnerId === connection.userId;
}

export const retry = internalMutation({
  args: change,
  handler: async ({ db }, args) => {
    const { row } = await checkpoint(db, args);
    const now = Date.now();
    requireExpectedRevision(args.expectedCheckpointRevision, row?.revision ?? 0);
    if (!row || retryState(row, now) !== "exhausted") throw new ConvexError("SYNC_NOT_EXHAUSTED");
    if (row.retryAt !== undefined && row.retryAt > now) throw new ConvexError("SYNC_DEFERRED");
    const revision = row.revision + 1;
    await db.patch(row._id, { revision, updatedAt: now, retryAt: undefined, consecutiveFailures: undefined });
    return { revision };
  },
});
