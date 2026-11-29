import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { checkpoint, completeOutlookReplacement, ownsOutlookReplacement, retryState, syncFailure, validateWindow } from "./integrationSync";
import { outlookWindow } from "./model/integrations";
import { queuedUsageCheck, type UsageCheck } from "./model/integrationCadenceJobs";
import { applyOutlookChange, outlookChange, replaceOutlookView } from "./model/outlookEvents";
import { graphCursor, graphCursorKind, initialGraphView, mapGraphDelta, graphSnapshot } from "./model/outlookDelta";

const recordCheckpoint = makeFunctionReference<"mutation">("integrationSync:record");
const readCheckpoint = makeFunctionReference<"query">("integrationSync:read");
const scope = { workspaceId: v.id("workspaces"), connectionId: v.id("integrationConnections"), accountId: v.string(),
  calendarId: v.string(), expectedConnectionRevision: v.number(), expectedCheckpointRevision: v.number() };
export const pollScope = v.object({ ...scope, viewWindow: v.optional(outlookWindow), primaryCalendarId: v.optional(v.string()) });
type PreparedPoll = { state: "deferred" | "exhausted" | "resync_required"; retryAt: number | null } | {
  state: "ready"; cursor: string | null; url: string; viewWindow?: Infer<typeof outlookWindow>; usageCheck?: UsageCheck;
  envelope: Pick<Doc<"integrationSecrets">, "iv" | "sealed" | "revision">;
  binding: Pick<Doc<"integrationConnections">, "_id" | "workspaceId" | "provider" | "userId" | "accountId" |
    "requestedScopes" | "scopeIds" | "metadataPolicy">;
};

async function pollSecrets(ctx: QueryCtx, connection: Doc<"integrationConnections">):
  Promise<Pick<Extract<PreparedPoll, { state: "ready" }>, "envelope" | "binding">> {
  const { _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy, revision } = connection;
  const envelope = await ctx.runQuery(internal.integrationSecrets.readSealed,
    { workspaceId, connectionId: _id, expectedConnectionRevision: revision });
  return { envelope, binding: { _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy } };
}

export const preparePoll = internalQuery({
  args: pollScope,
  handler: async (ctx, args): Promise<PreparedPoll> => {
    const { calendarId, viewWindow, accountId, primaryCalendarId, expectedCheckpointRevision, ...address } = args;
    const checkpoint = await ctx.runQuery(internal.integrationSync.read, { ...address, scopeId: calendarId, stream: "calendar_events" });
    if (checkpoint.revision !== expectedCheckpointRevision) throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
    const connection = await ctx.db.get("integrationConnections", address.connectionId);
    if (!connection || connection.accountId !== accountId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
    if (checkpoint.outlookNextWindow) return { state: "resync_required", retryAt: checkpoint.retryAt };
    if (viewWindow && checkpoint.revision && (viewWindow.startAt !== checkpoint.outlookWindow?.startAt ||
        viewWindow.endAt !== checkpoint.outlookWindow?.endAt)) throw new ConvexError("OUTLOOK_WINDOW_CONFLICT");
    if (checkpoint.state === "deferred" || checkpoint.state === "exhausted" || checkpoint.state === "resync_required") {
      return { state: checkpoint.state, retryAt: checkpoint.retryAt };
    }
    if (checkpoint.state !== "ready") throw new ConvexError("INTEGRATION_UNAVAILABLE");
    const window = checkpoint.outlookWindow ?? viewWindow;
    if (window) validateWindow(window);
    if (!checkpoint.cursor && !window) throw new ConvexError("INVALID_OUTLOOK_WINDOW");
    const url = checkpoint.cursor === null ? initialGraphView(calendarId, window!) : graphCursor(checkpoint.cursor, calendarId, primaryCalendarId);
    return { state: "ready", url, cursor: checkpoint.cursor, viewWindow: window,
      ...(checkpoint.usageCheck && { usageCheck: checkpoint.usageCheck }), ...await pollSecrets(ctx, connection) };
  },
});

async function recoveryPosition(ctx: Pick<QueryCtx, "db">, args: Infer<typeof pollScope>) {
  const { workspaceId, connectionId, expectedConnectionRevision, expectedCheckpointRevision, calendarId, accountId, viewWindow } = args;
  const address = { workspaceId, connectionId, expectedConnectionRevision, scopeId: calendarId, stream: "calendar_events" as const };
  const { connection, row } = await checkpoint(ctx.db, address);
  if (connection.accountId !== accountId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  if (!row?.cursor || row.revision !== expectedCheckpointRevision || !ownsOutlookReplacement(row, connection)) {
    throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  }
  const window = row.outlookNextWindow ?? row.outlookWindow;
  if (!window || (viewWindow && (window.startAt !== viewWindow.startAt || window.endAt !== viewWindow.endAt))) {
    throw new ConvexError("OUTLOOK_WINDOW_CONFLICT");
  }
  validateWindow(window);
  graphCursor(row.cursor, calendarId, args.primaryCalendarId);
  return { address, connection, expiredCursor: row.cursor, window, row };
}

export const prepareRecoveryPoll = internalQuery({
  args: pollScope,
  handler: async (ctx, args) => {
    const { connection, window, expiredCursor, row } = await recoveryPosition(ctx, args);
    const state = retryState(row, Date.now());
    if (state !== "ready") return { state, retryAt: row.retryAt ?? null } as const;
    return { state, viewWindow: window, expiredCursor, ...queuedUsageCheck(row, "outlook", connection.revision),
      ...await pollSecrets(ctx, connection) } as const;
  },
});

export const recordRecoveryFailure = internalMutation({
  args: { ...pollScope.fields, outcome: syncFailure },
  handler: async (ctx, { outcome, ...args }): Promise<{ revision: number }> => {
    const { address, row } = await recoveryPosition(ctx, args);
    return ctx.runMutation(recordCheckpoint, { ...address, expectedCheckpointRevision: args.expectedCheckpointRevision,
      outlookWindow: row.outlookWindow, outlookNextWindow: row.outlookNextWindow, outcome });
  },
});

const pageArgs = v.object({ ...scope, nextCursor: v.union(v.string(), v.null()), changes: v.array(outlookChange) });
type PageResult = { checkpointRevision: number; applied: number };

// Earlier Graph writes saved their cursor and bounds without indexing calendar coverage by owner.
export const backfillPartialCoverage = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async ({ db }, { cursor }) => {
    const { page, isDone, continueCursor } = await db.query("syncCheckpoints").paginate({ numItems: 64, cursor });
    let updated = 0;
    for (const row of page) {
      if (!row.stream.startsWith("calendar_events:")) continue;
      const calendarId = row.stream.slice("calendar_events:".length);
      let complete = false;
      if (row.cursor) {
        // A legacy primary alias leaves this stream's completeness uncertain even
        // when the historical primary ID is unavailable. This only sets a warning.
        // preparePoll independently requires the verified primary ID before any fetch.
        try {
          complete = graphCursorKind(row.cursor, calendarId, calendarId) === "$deltatoken";
        } catch { continue; }
      } else if (!row.outlookWindow || row.lastSuccessAt !== undefined) {
        continue;
      }
      if (complete && (!row.outlookWindow || row.outlookCoverageOwnerId)) continue;
      if (!complete && (row.outlookRecoveryOwnerId || row.outlookPartialOwnerId)) continue;
      const connection = await db.get("integrationConnections", row.connectionId);
      if (!connection || connection.provider !== "outlook" || connection.workspaceId !== row.workspaceId ||
          connection.state === "disconnected" || !connection.scopeIds.includes(calendarId)) continue;
      await db.patch(row._id, complete ? { outlookCoverageOwnerId: connection.userId } : { outlookPartialOwnerId: connection.userId });
      updated++;
    }
    return { isDone, continueCursor, updated };
  },
});

async function storePage(ctx: MutationCtx, args: Infer<typeof pageArgs>, window?: Infer<typeof outlookWindow>):
  Promise<{ ownerId: Doc<"integrationConnections">["userId"]; result: PageResult }> {
  if (args.changes.length > 50) throw new ConvexError("OUTLOOK_PAGE_LIMIT");
  const { workspaceId, connectionId, calendarId, expectedConnectionRevision, expectedCheckpointRevision } = args;
  const checkpoint = await ctx.runMutation(recordCheckpoint, { workspaceId, connectionId, scopeId: calendarId,
    stream: "calendar_events", expectedConnectionRevision, expectedCheckpointRevision,
    ...(window && { outlookWindow: window }), outcome: { kind: "success", cursor: args.nextCursor } });
  const connection = await ctx.db.get("integrationConnections", connectionId);
  if (!connection || connection.accountId !== args.accountId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  const now = Date.now();
  let applied = 0;
  for (const change of args.changes) {
    if (await applyOutlookChange(ctx.db, { workspaceId, connectionId, calendarId }, change, connection.metadataPolicy === "minimal", now)) {
      applied++;
    }
  }
  return { ownerId: connection.userId, result: { checkpointRevision: checkpoint.revision, applied } };
}

export const applyPage = internalMutation({
  args: pageArgs.fields,
  handler: async (ctx, args): Promise<PageResult> => (await storePage(ctx, args)).result,
});

// The trusted internal caller supplies the response for this account, selected
// calendar and request cursor. Continuation URLs are opaque checkpoint data.
const graphRequest = { ...pollScope.fields, requestCursor: v.union(v.null(), v.string()) };
const mappedPage = v.object({ ...graphRequest, cursor: v.string(), next: v.boolean(), mapped: v.array(v.union(outlookChange,
  v.object({ kind: v.literal("unversioned_removal"), externalEventId: v.string() }))) });

async function storeGraphDelta(ctx: MutationCtx,
  { requestCursor, primaryCalendarId, viewWindow, mapped, cursor, next, ...args }: Infer<typeof mappedPage>): Promise<PageResult> {
  const { workspaceId, connectionId, calendarId, expectedConnectionRevision, expectedCheckpointRevision } = args;
  const checkpoint = await ctx.runQuery(readCheckpoint, { workspaceId, connectionId, scopeId: calendarId,
    stream: "calendar_events", expectedConnectionRevision });
  if (checkpoint.revision !== expectedCheckpointRevision || checkpoint.cursor !== requestCursor) {
    throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  }
  if (requestCursor !== null) graphCursor(requestCursor, calendarId, primaryCalendarId);
  graphCursor(cursor, calendarId, primaryCalendarId, next ? "$skiptoken" : "$deltatoken");
  if (mapped.length > 50) throw new ConvexError("OUTLOOK_PAGE_LIMIT");
  const versioned = new Set(mapped.filter(change => change.kind !== "unversioned_removal").map(change => change.externalEventId));
  const changes: Infer<typeof outlookChange>[] = [];
  for (const change of mapped) {
    if (change.kind !== "unversioned_removal") {
      changes.push(change);
      continue;
    }
    const { externalEventId } = change;
    // At this exact checkpoint, the tombstone removes the last observed version.
    // Its position relative to a same-page update or an unseen version is unknown.
    if (versioned.has(externalEventId)) throw new ConvexError("OUTLOOK_REMOVAL_VERSION_UNKNOWN");
    const marker = await ctx.db.query("outlookEventVersions").withIndex("by_workspace_connection_calendar_event", q =>
      q.eq("workspaceId", workspaceId).eq("connectionId", connectionId).eq("calendarId", calendarId)
        .eq("externalEventId", externalEventId)).unique();
    if (!marker) throw new ConvexError("OUTLOOK_REMOVAL_VERSION_UNKNOWN");
    changes.push({ kind: "removed", externalEventId, sourceUpdatedAt: marker.sourceUpdatedAt,
      sourceSubmillisecondTicks: marker.sourceSubmillisecondTicks });
  }
  const { ownerId, result } = await storePage(ctx, { ...args, nextCursor: cursor, changes }, viewWindow);
  const row = await ctx.db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q
    .eq("workspaceId", workspaceId).eq("connectionId", connectionId).eq("stream", "calendar_events:" + calendarId)).unique();
  if (!row) throw new ConvexError("OUTLOOK_CHECKPOINT_CONFLICT");
  if (next) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cursor)));
    const digest = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    const recent = row.outlookNextCursorDigests ?? [];
    if (cursor === requestCursor || recent.includes(digest)) throw new ConvexError("OUTLOOK_CURSOR_LOOP");
    await ctx.db.patch(row._id, { outlookPartialOwnerId: ownerId, outlookNextCursorDigests: [...recent.slice(-31), digest] });
  } else if (row.outlookNextCursorDigests || row.outlookPartialOwnerId || row.outlookSavedReadFailed !== undefined ||
      row.outlookConfirmedConnectionRevision !== expectedConnectionRevision || (row.outlookWindow && !row.outlookCoverageOwnerId)) {
    await ctx.db.patch(row._id, { outlookPartialOwnerId: undefined, outlookSavedReadFailed: undefined, outlookNextCursorDigests: undefined,
      outlookConfirmedConnectionRevision: expectedConnectionRevision,
      outlookCoverageOwnerId: row.outlookWindow ? ownerId : undefined });
  }
  return result;
}

// An action strips unconsented fields before crossing the mutation boundary.
export const applyMappedDelta = internalMutation({
  args: mappedPage,
  handler: storeGraphDelta,
});

export const applyGraphPage = internalMutation({
  args: { ...graphRequest, graphPage: v.any() },
  handler: async (ctx, { graphPage, ...args }): Promise<PageResult> => {
    const connection = await ctx.db.get("integrationConnections", args.connectionId);
    if (!connection || connection.workspaceId !== args.workspaceId || connection.accountId !== args.accountId) {
      throw new ConvexError("INTEGRATION_UNAVAILABLE");
    }
    const mapped = mapGraphDelta(graphPage, args.calendarId, args.primaryCalendarId, connection.metadataPolicy === "minimal");
    return storeGraphDelta(ctx, { ...args, ...mapped });
  },
});

const replacementScope = { ...scope, expiredCursor: v.string(), viewWindow: outlookWindow, primaryCalendarId: v.optional(v.string()) };
const mappedSnapshot = v.object({ ...replacementScope, cursor: v.string(), changes: v.array(outlookChange) });

async function storeReplacement(ctx: MutationCtx, args: Infer<typeof mappedSnapshot>): Promise<PageResult> {
  const { workspaceId, connectionId, calendarId, accountId, expiredCursor, viewWindow, cursor, changes, primaryCalendarId,
    expectedCheckpointRevision, expectedConnectionRevision } = args;
  graphCursor(expiredCursor, calendarId, primaryCalendarId);
  graphCursor(cursor, calendarId, primaryCalendarId, "$deltatoken");
  if (changes.length > 200) throw new ConvexError("OUTLOOK_SNAPSHOT_LIMIT");
  const active = changes.filter(change => change.kind !== "removed");
  if (active.length !== changes.length || new Set(active.map(change => change.externalEventId)).size !== active.length) {
    throw new ConvexError("OUTLOOK_SNAPSHOT_AMBIGUOUS");
  }
  // All checks, snapshot rows and the single cursor advance share a transaction.
  const completed = await completeOutlookReplacement(ctx.db, { workspaceId, connectionId, scopeId: calendarId,
    stream: "calendar_events", accountId, expectedCheckpointRevision, expectedConnectionRevision,
    requestCursor: expiredCursor, outlookWindow: viewWindow, nextCursor: cursor });
  const connection = await ctx.db.get("integrationConnections", connectionId);
  if (!connection) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  const applied = await replaceOutlookView(ctx.db, { workspaceId, connectionId, calendarId }, viewWindow,
    active, connection.metadataPolicy === "minimal", Date.now());
  return { checkpointRevision: completed.revision, applied };
}

export const applyMappedReplacement = internalMutation({ args: mappedSnapshot, handler: storeReplacement });

export const recoverGraphView = internalMutation({
  args: { ...replacementScope,
    pages: v.array(v.object({ requestCursor: v.union(v.null(), v.string()), graphPage: v.any() })) },
  handler: async (ctx, args): Promise<PageResult> => {
    const { workspaceId, connectionId, calendarId, accountId, expiredCursor, pages, primaryCalendarId } = args;
    const connection = await ctx.db.get("integrationConnections", connectionId);
    if (!connection || connection.workspaceId !== workspaceId || connection.accountId !== accountId) {
      throw new ConvexError("INTEGRATION_UNAVAILABLE");
    }
    const allowTitle = connection.metadataPolicy === "minimal";
    const snapshot = graphSnapshot(pages, calendarId, primaryCalendarId, expiredCursor, allowTitle);
    return storeReplacement(ctx, { ...args, cursor: snapshot.cursor, changes: snapshot.changes });
  },
});
