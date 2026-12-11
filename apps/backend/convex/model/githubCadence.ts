import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { validGrantedScopes, validGithubRepositories } from "./connectionPolicy";
import { cancelPendingJob, type Cadence } from "./integrationCadenceJobs";
import { queueRepositoryRead } from "./githubPrBatch";
import { requireExpectedRevision } from "./operations";
import { queueGithubDiscovery, stopGithubDiscovery } from "./githubDiscovery";

const prefix = "github:auto:";
type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;

export async function selectedGithubRepositories(db: DatabaseReader, connection: Connection) {
  if (connection.provider !== "github" || connection.state === "disconnected" || !connection.secretRef ||
      !validGithubRepositories(connection.scopeIds) ||
      !validGrantedScopes("github", connection.requestedScopes, connection.grantedScopes)) return [];
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
  return secret?._id === connection.secretRef ? connection.scopeIds : [];
}

function checkpointFor(db: DatabaseReader, connection: Connection, repository: string) {
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q.eq("workspaceId", connection.workspaceId)
    .eq("connectionId", connection._id).eq("stream", prefix + repository)).unique();
}

type PublicCadence = Pick<Cadence, "revision" | "intervalHours" | "nextAt" | "stopReason" | "usageDeferred">;

async function publicCadence(db: DatabaseReader, connection: Connection, row: Checkpoint | null): Promise<PublicCadence | undefined> {
  const cadence = row?.githubCadence;
  if (!cadence) return;
  const off: PublicCadence = { revision: cadence.revision, intervalHours: 0 };
  if (!cadence.intervalHours || !cadence.wakeJobId || connection.state !== "active" ||
      cadence.ownerId !== connection.userId || cadence.connectionRevision !== connection.revision) return off;
  const wake = await db.system.get("_scheduled_functions", cadence.wakeJobId);
  if (wake?.state.kind !== "pending" && wake?.state.kind !== "inProgress") return { ...off, stopReason: "read_failed" };
  return { revision: cadence.revision, intervalHours: cadence.intervalHours, nextAt: cadence.nextAt,
    ...(cadence.usageDeferred && { usageDeferred: true }) };
}

export async function listGithubRepositories(db: DatabaseReader, connection: Connection, now: number) {
  const repositories = await selectedGithubRepositories(db, connection);
  const retryAt = connection.githubRateLimitedUntil;
  const cooling = retryAt !== undefined && retryAt > now;
  const refreshState = connection.state !== "active" ? "unavailable" as const : cooling ? "cooldown" as const : "ready" as const;
  return Promise.all(repositories.map(async repository => {
    const row = await checkpointFor(db, connection, repository);
    const cadence = await publicCadence(db, connection, row);
    return { repository, checkpointRevision: row?.revision ?? 0, refreshState, ...(cadence && { cadence }), ...(cooling && { retryAt }) };
  }));
}

async function stop(ctx: MutationCtx, row: Checkpoint, fromWake = false) {
  const cadence = row.githubCadence;
  if (!cadence?.intervalHours) return;
  if (!fromWake) await cancelPendingJob(ctx, cadence.wakeJobId);
  await stopGithubDiscovery(ctx, row);
  // Pending and in-flight automatic link reads recheck this exact revision.
  await ctx.db.patch(row._id, { githubCadence: { intervalHours: 0, revision: cadence.revision + 1,
    connectionRevision: cadence.connectionRevision, ownerId: cadence.ownerId } });
}

/**
 * Pull request status is now read when the owner looks at it (model/githubPrBatch.ts), so a repository can only
 * have its legacy schedule turned off. Turning one on is refused.
 */
export async function setRepositoryCadence(ctx: MutationCtx, connection: Connection, repository: string,
  expectedCheckpointRevision: number, expectedCadenceRevision: number, intervalHours: Cadence["intervalHours"]) {
  const row = await checkpointFor(ctx.db, connection, repository);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  requireExpectedRevision(expectedCadenceRevision, row?.githubCadence?.revision ?? 0);
  if (intervalHours) throw new ConvexError("GITHUB_SCHEDULE_RETIRED");
  if (row) await stop(ctx, row);
}

/** A wake left by the retired hourly schedule ends that schedule instead of reading. */
export async function wakeRepositoryCadence(ctx: MutationCtx, checkpointId: Id<"syncCheckpoints">, revision: number, dueAt: number) {
  const row = await ctx.db.get("syncCheckpoints", checkpointId);
  const cadence = row?.githubCadence;
  if (!row || !cadence?.intervalHours || cadence.revision !== revision || cadence.nextAt !== dueAt) return;
  await stop(ctx, row, true);
}

export async function stopGithubCadences(ctx: MutationCtx, connection: Connection) {
  const rows = await Promise.all(connection.scopeIds.slice(0, 64).map(repository => checkpointFor(ctx.db, connection, repository)));
  for (const row of rows) if (row?.githubCadence?.intervalHours) await stop(ctx, row);
}

/**
 * Owner-requested, by opening or refreshing Pull requests: one batched read of every tracked pull request and one
 * look for new ones in each selected repository. A repository read in the last minute is skipped.
 */
export async function refreshGithubRepositoriesNow(ctx: MutationCtx, connection: Connection, now: number) {
  let queued = 0, repositories = 0, recent = 0;
  for (const repository of await selectedGithubRepositories(ctx.db, connection)) {
    const result = await queueRepositoryRead(ctx, connection, repository, now);
    if (result !== "queued") { recent++; continue; }
    repositories++;
    queued++;
    const row = await checkpointFor(ctx.db, connection, repository);
    if (row) await queueGithubDiscovery(ctx, connection, repository, row._id);
  }
  return { queued, repositories, recent, off: 0 };
}
