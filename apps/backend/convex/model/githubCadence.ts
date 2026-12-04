import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { queueAutomaticGithubRefresh } from "../githubRefresh";
import { authorize } from "./access";
import { validGrantedScopes, validGithubRepositories } from "./connectionPolicy";
import { cancelPendingJob, createRefreshCheckpoint, nextUsageCheck, prepareCadenceEdit, scheduleCadenceWake, type Cadence } from "./integrationCadenceJobs";
import { requireExpectedRevision } from "./operations";
import { queueGithubDiscovery, stopGithubDiscovery } from "./githubDiscovery";

const prefix = "github:auto:";
const hour = 3_600_000;
const pageSize = 25;
/** Tracked pull requests read per repository when the owner asks to refresh now. */
const refreshNowLimit = 50;
/** A repeated refresh-now inside this window reads nothing new. */
export const refreshNowSpacingMs = 60_000;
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

async function advancePage(ctx: MutationCtx, connection: Connection, repository: string, checkpointId: Id<"syncCheckpoints">,
  cursor: string | undefined, cadenceRevision: number) {
  // Keys are <lowercase-repository>#<number>. Legacy rows use githubSync:backfillLinks.
  const slug = repository.toLowerCase();
  const page = await ctx.db.query("externalLinks").withIndex("by_workspace_github_pr_removed", q => q.eq("workspaceId", connection.workspaceId)
    .gte("githubPrKey", slug + "#").lt("githubPrKey", slug + "$")).paginate({ cursor: cursor ?? null, numItems: pageSize, maximumRowsRead: pageSize + 1 });
  for (const link of page.page) {
    // A merged pull request cannot change again; reading it would only spend quota.
    if (link.githubPullRequest?.state === "merged") continue;
    await queueAutomaticGithubRefresh(ctx, link, connection, repository, checkpointId, cadenceRevision);
  }
  await ctx.db.patch(checkpointId, { githubCadenceCursor: page.isDone ? undefined : page.continueCursor });
}

async function schedule(ctx: MutationCtx, connection: Connection, repository: string, checkpointId: Id<"syncCheckpoints">,
  cursor: string | undefined, cadence: Cadence, now: number, readPage: boolean, heldUntil: number | undefined) {
  const retryAt = connection.githubRateLimitedUntil;
  const cooling = retryAt !== undefined && retryAt > now;
  const nextAt = heldUntil ?? (cooling ? retryAt : now + cadence.intervalHours * hour);
  await scheduleCadenceWake(ctx, "github", checkpointId, { ...cadence, usageDeferred: heldUntil === undefined ? undefined : true }, nextAt);
  if (readPage && heldUntil === undefined && !cooling) {
    await advancePage(ctx, connection, repository, checkpointId, cursor, cadence.revision);
    // One owner-PR discovery read per automatic interval, under the same cadence revision.
    await queueGithubDiscovery(ctx, connection, repository, checkpointId, cadence.revision);
  }
}

export async function setRepositoryCadence(ctx: MutationCtx, connection: Connection, repository: string,
  expectedCheckpointRevision: number, expectedCadenceRevision: number, intervalHours: Cadence["intervalHours"], now: number) {
  const row = await checkpointFor(ctx.db, connection, repository);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  requireExpectedRevision(expectedCadenceRevision, row?.githubCadence?.revision ?? 0);
  if (!intervalHours) {
    if (row) await stop(ctx, row);
    return;
  }
  const prior = await publicCadence(ctx.db, connection, row);
  if (prior?.intervalHours === intervalHours) return;
  const heldUntil = await prepareCadenceEdit(ctx, connection, row?.githubCadence, prior, now, connection.githubRateLimitedUntil);
  const id = row?._id ?? await createRefreshCheckpoint(ctx, connection, prefix + repository, now, {});
  await schedule(ctx, connection, repository, id, row?.githubCadenceCursor, { intervalHours,
    revision: expectedCadenceRevision + 1, ownerId: connection.userId, connectionRevision: connection.revision }, now, !prior?.intervalHours, heldUntil);
}

export async function wakeRepositoryCadence(ctx: MutationCtx, checkpointId: Id<"syncCheckpoints">, revision: number, dueAt: number) {
  const row = await ctx.db.get("syncCheckpoints", checkpointId);
  const cadence = row?.githubCadence, now = Date.now();
  if (!row || !cadence?.intervalHours || cadence.revision !== revision || cadence.nextAt !== dueAt || now < dueAt) return;
  const source = await ctx.db.get("integrationConnections", row.connectionId);
  const repository = row.stream.slice(prefix.length);
  if (!row.stream.startsWith(prefix) || !source || source.state !== "active" || source.userId !== cadence.ownerId ||
      source.workspaceId !== row.workspaceId || source.revision !== cadence.connectionRevision ||
      !(await selectedGithubRepositories(ctx.db, source)).includes(repository)) {
    await stop(ctx, row, true);
    return;
  }
  try {
    await authorize(ctx.db, row.workspaceId, cadence.ownerId, "manage");
  } catch (error) {
    if (!(error instanceof ConvexError)) throw error;
    await stop(ctx, row, true);
    return;
  }
  const heldUntil = nextUsageCheck(now, source.githubRateLimitedUntil);
  await schedule(ctx, source, repository, checkpointId, row.githubCadenceCursor, cadence, now, true, heldUntil);
}

export async function stopGithubCadences(ctx: MutationCtx, connection: Connection) {
  const rows = await Promise.all(connection.scopeIds.slice(0, 64).map(repository => checkpointFor(ctx.db, connection, repository)));
  for (const row of rows) if (row?.githubCadence?.intervalHours) await stop(ctx, row);
}

/**
 * Owner-requested: read every tracked open pull request in each repository with automatic refresh on,
 * and look for new ones, without moving the schedule. A repository read in the last minute is skipped.
 */
export async function refreshGithubRepositoriesNow(ctx: MutationCtx, connection: Connection, now: number) {
  let queued = 0, repositories = 0, recent = 0, off = 0;
  for (const repository of await selectedGithubRepositories(ctx.db, connection)) {
    const row = await checkpointFor(ctx.db, connection, repository);
    const cadence = row && await publicCadence(ctx.db, connection, row);
    if (!row || !cadence?.intervalHours || cadence.stopReason || !row.githubCadence) { off++; continue; }
    if (row.githubRefreshNowAt !== undefined && now - row.githubRefreshNowAt < refreshNowSpacingMs) { recent++; continue; }
    await ctx.db.patch(row._id, { githubRefreshNowAt: now });
    repositories++;
    const slug = repository.toLowerCase();
    const links = await ctx.db.query("externalLinks").withIndex("by_workspace_removed_github_pr", q =>
      q.eq("workspaceId", connection.workspaceId).eq("removedAt", undefined).gte("githubPrKey", slug + "#").lt("githubPrKey", slug + "$"))
      .take(refreshNowLimit);
    for (const link of links) {
      if (link.githubPullRequest?.state === "merged") continue;
      if (await queueAutomaticGithubRefresh(ctx, link, connection, repository, row._id, row.githubCadence.revision)) queued++;
    }
    await queueGithubDiscovery(ctx, connection, repository, row._id, row.githubCadence.revision);
  }
  return { queued, repositories, recent, off };
}
