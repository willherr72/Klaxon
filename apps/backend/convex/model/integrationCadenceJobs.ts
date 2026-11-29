import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, DatabaseReader, MutationCtx } from "../_generated/server";

type Checkpoint = Doc<"syncCheckpoints">;
export type Cadence = NonNullable<Checkpoint["linearCadence"]>;
type Provider = "linear" | "outlook";

export function automaticImportsDeferred() {
  return process.env.KLAXON_DEFER_AUTOMATIC_IMPORTS === "true";
}

export type UsageCheck = { checkpointId: Id<"syncCheckpoints">; jobId: Id<"_scheduled_functions"> };

export function importCheckpoints(db: DatabaseReader, connection: Doc<"integrationConnections">) {
  const { workspaceId, _id: connectionId } = connection;
  if (connection.provider === "github") {
    return db.query("syncCheckpoints").withIndex("by_workspace_connection_cadence_stream", q => q
      .eq("workspaceId", workspaceId).eq("connectionId", connectionId).eq("githubCadence.revision", undefined));
  }
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
    q.eq("workspaceId", workspaceId).eq("connectionId", connectionId));
}

export function queuedUsageCheck(row: Checkpoint | null, provider: Provider | "github", connectionRevision: number): { usageCheck?: UsageCheck } {
  if (provider === "github") return {};
  const read = provider === "linear" ? row?.linearRefreshJob : row?.outlookRefreshJob;
  const cadence = provider === "linear" ? row?.linearCadence : row?.outlookCadence;
  return row && read?.automatic && read.checkpointRevision === row.revision &&
    read.connectionRevision === connectionRevision && (cadence?.usageDeferred || automaticImportsDeferred())
    ? { usageCheck: { checkpointId: row._id, jobId: read.id } } : {};
}

export function deferQueuedRead(ctx: ActionCtx, check: UsageCheck, expectedCheckpointRevision: number) {
  return ctx.runMutation(internal.integrationSync.deferQueuedRead, { ...check, expectedCheckpointRevision });
}

export function createRefreshCheckpoint(ctx: MutationCtx, connection: Doc<"integrationConnections">, stream: string, now: number,
  fields: Pick<Checkpoint, "linearRefreshJob" | "outlookRefreshJob" | "outlookWindow" | "outlookPartialOwnerId">) {
  return ctx.db.insert("syncCheckpoints", { workspaceId: connection.workspaceId, connectionId: connection._id, stream, revision: 0,
    publicId: crypto.randomUUID(), createdAt: now, updatedAt: now, ...fields });
}

export async function cancelPendingJob(ctx: MutationCtx, id?: Id<"_scheduled_functions">) {
  if (!id) return;
  const job = await ctx.db.system.get("_scheduled_functions", id);
  if (job?.state.kind === "pending") await ctx.scheduler.cancel(id);
  return job?.state.kind;
}

export async function scheduleCadenceWake(ctx: MutationCtx, provider: Provider | "github", checkpointId: Id<"syncCheckpoints">, cadence: Cadence, nextAt: number) {
  const wake = { github: internal.connections.wakeGithubCadence, outlook: internal.connections.wakeOutlookCadence,
    linear: internal.connections.wakeLinearCadence }[provider];
  const wakeJobId = await ctx.scheduler.runAt(nextAt, wake, {
    checkpointId, cadenceRevision: cadence.revision, dueAt: nextAt,
  });
  const field = `${provider}Cadence` as const;
  await ctx.db.patch(checkpointId, { [field]: { ...cadence, nextAt, wakeJobId } });
}

export function nextUsageCheck(now: number, retryAt?: number, prior?: Pick<Cadence, "usageDeferred" | "nextAt">) {
  if (automaticImportsDeferred()) return Math.max(now + 24 * 3_600_000, retryAt ?? 0);
  // A frequency edit can replace the wake, but only a due check releases a held cadence.
  if (prior?.usageDeferred && prior.nextAt !== undefined) return Math.max(prior.nextAt, retryAt ?? 0);
}

export async function prepareCadenceEdit(ctx: MutationCtx, connection: Doc<"integrationConnections">,
  saved: Cadence | undefined, visible: Pick<Cadence, "usageDeferred" | "nextAt"> | undefined, now: number, retryAt?: number) {
  const wakeState = await cancelPendingJob(ctx, saved?.wakeJobId);
  const heldUntil = nextUsageCheck(now, retryAt, visible);
  // Snapshot restores can keep an active hold and its job ID while omitting the scheduler row.
  if (saved?.wakeJobId && wakeState === undefined && saved.intervalHours && saved.usageDeferred && !saved.stopReason &&
      saved.ownerId === connection.userId && saved.connectionRevision === connection.revision &&
      saved.nextAt !== undefined && saved.nextAt > now) {
    return Math.max(saved.nextAt, retryAt ?? 0, heldUntil ?? 0);
  }
  return heldUntil;
}

export async function stopCadence(ctx: MutationCtx, provider: Provider, row: Checkpoint,
  { fenceRead, fromWake, stopReason }: { fenceRead: boolean; fromWake?: true; stopReason?: Cadence["stopReason"] }) {
  const field = provider === "outlook" ? "outlookCadence" : "linearCadence";
  const readField = provider === "outlook" ? "outlookRefreshJob" : "linearRefreshJob";
  const cadence = row[field];
  if (!cadence?.intervalHours) return;
  // Scheduled mutations see their own job as pending. Canceling it rolls back
  // the transaction. Clearing the cadence also invalidates later duplicate wakes.
  if (!fromWake) await cancelPendingJob(ctx, cadence.wakeJobId);
  const read = row[readField];
  if (fenceRead && read?.automatic && read.checkpointRevision === row.revision) {
    await cancelPendingJob(ctx, read.id);
    // An action may already have left the transaction. It must not publish a late result.
    await ctx.db.patch(row._id, { revision: row.revision + 1, updatedAt: Date.now(), [readField]: undefined });
  }
  await ctx.db.patch(row._id, { [field]: { revision: cadence.revision + 1, intervalHours: 0,
    ownerId: cadence.ownerId, connectionRevision: cadence.connectionRevision, stopReason } });
}
