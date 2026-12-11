import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "../_generated/server";
import { ownsWorkspace, reconcileDirectRead, type refreshObservation } from "../githubRefresh";
import { linkCandidates, maxLinksPerPage } from "../githubSync";
import { validGrantedScopes } from "./connectionPolicy";
import { batchReadLimit } from "./githubRefreshReader";
import { manualPrKey, refreshSources, selectRefreshSource } from "./githubRefresh";

/**
 * Pull request status is read when the owner looks at it, not on a schedule. Opening Pull requests (or coming
 * back to it) queues one batched GitHub read per selected repository; that read writes only the links whose
 * pull request actually changed, so an unchanged repository costs one small checkpoint write.
 */

type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;
type Batch = NonNullable<Checkpoint["githubBatch"]>;
type Link = Doc<"externalLinks">;
export type BatchJob = { checkpointId: Id<"syncCheckpoints">; operationId: string };
export type BatchResult = NonNullable<Batch["lastResult"]>;

const prefix = "github:auto:";
/** One run covers token renewal (30 s) and one read (20 s). A late action cannot publish after this. */
export const batchLeaseMs = 120_000;
/** A repository read in the last minute is not read again. */
export const readSpacingMs = 60_000;
/** Links scanned per repository; merged pull requests among them are skipped without a read. */
const trackedScanLimit = 200;
const runBatch = makeFunctionReference<"action", BatchJob>("githubPrBatchAction:run");

export function repositoryCheckpoint(db: DatabaseReader, connection: Connection, repository: string) {
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q.eq("workspaceId", connection.workspaceId)
    .eq("connectionId", connection._id).eq("stream", prefix + repository)).unique();
}

function history(job: Batch | undefined) {
  return job ? { lastResult: job.lastResult, lastResultAt: job.lastResultAt, lastConfirmedAt: job.lastConfirmedAt,
    lastConfirmedRevision: job.lastConfirmedRevision } : {};
}

export type QueueResult = "queued" | "recent" | "cooldown";

/**
 * Queues one batched read of the repository's tracked pull requests. A read that ran in the last minute, or is
 * running now, is not repeated; `force` (a newly discovered pull request) asks for one more read after it.
 * The caller has checked that the connection's owner owns the workspace and selected this repository.
 */
export async function queueRepositoryRead(ctx: MutationCtx, connection: Connection, repository: string, now: number,
  force = false): Promise<QueueResult> {
  if ((connection.githubRateLimitedUntil ?? 0) > now) return "cooldown";
  const existing = await repositoryCheckpoint(ctx.db, connection, repository);
  // A repository's read checkpoint carries a stopped schedule marker, as every legacy one does, so it is never
  // listed among the connection's import streams (importCheckpoints keys on the schedule revision).
  const id = existing?._id ?? await ctx.db.insert("syncCheckpoints", { workspaceId: connection.workspaceId, connectionId: connection._id,
    stream: prefix + repository, revision: 0, publicId: crypto.randomUUID(), createdAt: now, updatedAt: now,
    githubCadence: { intervalHours: 0, revision: 1, ownerId: connection.userId, connectionRevision: connection.revision } });
  const prior = existing?.githubBatch;
  if (prior?.operationId && (prior.leaseUntil ?? 0) > now && prior.connectionRevision === connection.revision) {
    // A read that has not started yet will see the new link anyway; only a running one must read again.
    if (force && prior.started && !prior.again) await ctx.db.patch(id, { githubBatch: { ...prior, again: true } });
    return "recent";
  }
  if (!force && existing?.githubRefreshNowAt !== undefined && now - existing.githubRefreshNowAt < readSpacingMs) return "recent";
  const operationId = crypto.randomUUID();
  const jobId = await ctx.scheduler.runAfter(0, runBatch, { checkpointId: id, operationId });
  await ctx.db.patch(id, { githubRefreshNowAt: now, githubBatch: { ...history(prior), operationId, jobId, ownerId: connection.userId,
    connectionRevision: connection.revision, leaseUntil: now + batchLeaseMs } });
  return "queued";
}

/** The exact queued read, still authorized for the owner, connection revision and selected repository. */
export async function currentBatch(db: DatabaseReader, { checkpointId, operationId }: BatchJob) {
  const row = await db.get(checkpointId);
  const job = row?.githubBatch;
  if (!row || !job?.operationId || job.operationId !== operationId || !row.stream.startsWith(prefix) ||
      job.leaseUntil === undefined || job.leaseUntil <= Date.now()) return;
  const repository = row.stream.slice(prefix.length);
  const connection = await db.get(row.connectionId);
  if (!connection || connection.provider !== "github" || connection.state !== "active" ||
      connection.workspaceId !== row.workspaceId || connection.userId !== job.ownerId ||
      connection.revision !== job.connectionRevision || !connection.scopeIds.includes(repository) ||
      !validGrantedScopes("github", connection.requestedScopes, connection.grantedScopes) ||
      !await ownsWorkspace(db, row.workspaceId, connection.userId)) return;
  return { row, job, connection, repository };
}

export type SelectedBatch = NonNullable<Awaited<ReturnType<typeof currentBatch>>>;

/** Ends the read, records its result and, when another read was asked for meanwhile, queues it. */
export async function releaseBatch(ctx: MutationCtx, selected: Pick<SelectedBatch, "row" | "connection" | "repository">,
  result?: BatchResult) {
  const job = (await ctx.db.get(selected.row._id))?.githubBatch;
  if (!job) return;
  const now = Date.now();
  await ctx.db.patch(selected.row._id, { githubBatch: { ...history(job), ownerId: job.ownerId, connectionRevision: job.connectionRevision,
    ...(result && { lastResult: result, lastResultAt: now }),
    ...(result === "success" && { lastConfirmedAt: now, lastConfirmedRevision: job.connectionRevision }) } });
  if (job.again && result !== "rate_limited" && result !== "unauthorized") {
    const connection = await ctx.db.get(selected.connection._id);
    if (connection?.state === "active" && connection.revision === job.connectionRevision) {
      await queueRepositoryRead(ctx, connection, selected.repository, now, true);
    }
  }
}

/** Resolves each link's prior connection once per run. */
function priorConnections(db: DatabaseReader) {
  const cache = new Map<Id<"integrationConnections">, Connection | null>();
  return async (link: Link) => {
    const id = link.githubPullRequest?.connectionId;
    if (!id) return null;
    if (!cache.has(id)) cache.set(id, await db.get(id));
    return cache.get(id)!;
  };
}

/** Numbers of the open or closed pull requests this connection should read: tracked, on a live task, not merged. */
export async function trackedPullRequests(db: DatabaseReader, connection: Connection, repository: string) {
  const slug = repository.toLowerCase();
  const rows = await db.query("externalLinks").withIndex("by_workspace_removed_github_pr", q =>
    q.eq("workspaceId", connection.workspaceId).eq("removedAt", undefined).gte("githubPrKey", slug + "#").lt("githubPrKey", slug + "$"))
    .take(trackedScanLimit);
  // A merged pull request cannot change again; reading it would only spend quota.
  const links = rows.filter(link => link.githubPullRequest?.state !== "merged" && manualPrKey(link)?.startsWith(slug + "#"));
  if (!links.length) return [];
  const sources = await refreshSources(db, connection.workspaceId, connection.userId, links);
  const prior = priorConnections(db);
  const numbers = new Set<number>();
  for (const link of links) {
    const task = await db.get(link.taskId);
    if (!task || task.workspaceId !== link.workspaceId || task.status === "archived") continue;
    const source = selectRefreshSource(link, sources, await prior(link));
    if (source?.connection._id !== connection._id || source.repository !== repository) continue;
    numbers.add(source.number);
    if (numbers.size >= batchReadLimit) break;
  }
  return [...numbers];
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  }
  return value;
}
const same = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));

type Observation = Infer<typeof refreshObservation>;

/**
 * Applies a batch of observations. Each link is reconciled exactly as a single direct read would be, but a link
 * whose stored read already matches is not written, so open pages do not reload for nothing.
 */
export async function applyObservations(ctx: { db: DatabaseWriter }, selected: SelectedBatch, observations: Observation[]) {
  const { connection, repository } = selected;
  const slug = repository.toLowerCase();
  const now = Date.now();
  const prior = priorConnections(ctx.db);
  let sources: Connection[] | undefined;
  let written = 0;
  for (const observation of observations) {
    const key = slug + "#" + observation.number;
    const candidates = await linkCandidates(ctx.db, connection.workspaceId, key, maxLinksPerPage);
    const samePr = candidates.filter(candidate => manualPrKey(candidate) === key);
    if (!samePr.length) continue;
    sources ??= await refreshSources(ctx.db, connection.workspaceId, connection.userId, samePr);
    for (const link of samePr) {
      const task = await ctx.db.get(link.taskId);
      if (!task || task.workspaceId !== link.workspaceId || task.status === "archived") continue;
      const source = selectRefreshSource(link, sources, await prior(link));
      if (source?.connection._id !== connection._id || source.repository !== repository || source.number !== observation.number) continue;
      let reconciled: ReturnType<typeof reconcileDirectRead>;
      try {
        reconciled = reconcileDirectRead(samePr, link, connection, repository, observation);
      } catch (error) {
        // A stale or conflicting observation for one pull request leaves that link as it was.
        if (error instanceof ConvexError) continue;
        throw error;
      }
      const { changed, snapshot } = reconciled;
      if (!changed && link.githubPrKey === key && same(link.githubPullRequest, snapshot)) continue;
      await ctx.db.patch(link._id, { githubPrKey: key, githubPullRequest: snapshot,
        ...(changed && { revision: link.revision + 1, updatedAt: now }) });
      written++;
    }
  }
  return written;
}

/** When this repository's tracked pull requests were last confirmed with GitHub under the connection's current grant. */
export async function lastRepositoryConfirmation(db: DatabaseReader, connection: Connection, repository: string) {
  const job = (await repositoryCheckpoint(db, connection, repository))?.githubBatch;
  return job?.lastConfirmedRevision === connection.revision ? job.lastConfirmedAt : undefined;
}
