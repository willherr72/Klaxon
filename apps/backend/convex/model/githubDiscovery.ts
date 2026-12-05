import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "../_generated/server";
import { ownsWorkspace, queueAutomaticGithubRefresh } from "../githubRefresh";
import { validGrantedScopes } from "./connectionPolicy";
import { discoveryPageSize, validDiscoveredPullRequest, type DiscoveredPullRequest } from "./githubDiscoveryHttp";
import { cadenceAllowsRead } from "./githubRefresh";
import { cancelPendingJob } from "./integrationCadenceJobs";
import { addReference } from "./referenceStore";
import { applyTaskDomainCommand } from "./taskDomain";

type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;
type Discovery = NonNullable<Checkpoint["githubDiscovery"]>;
export type DiscoveryJob = { checkpointId: Id<"syncCheckpoints">; operationId: string };
export type DiscoveryResult = NonNullable<Discovery["lastResult"]>;

const prefix = "github:auto:";
/** One run covers token renewal (30 s) and one read (15 s). A late action cannot publish after this. */
export const discoveryLeaseMs = 120_000;
/** New Inbox tasks per repository run. Remaining PRs are still open and are picked up by the next run. */
export const maxCreatedPerRun = 10;
const titleLength = 256;
const runDiscovery = makeFunctionReference<"action", DiscoveryJob>("githubDiscoveryAction:run");

function invalid(): never {
  throw new ConvexError("INVALID_GITHUB_DISCOVERY");
}

/** Called by an automatic repository wake after the cadence and owner have been authorized. */
export async function queueGithubDiscovery(ctx: MutationCtx, connection: Connection, repository: string,
  checkpointId: Id<"syncCheckpoints">, cadenceRevision: number) {
  const now = Date.now();
  if (connection.githubDiscoveryDisabled || (connection.githubRateLimitedUntil ?? 0) > now ||
      !await cadenceAllowsRead(ctx.db, connection, repository, { checkpointId, cadenceRevision }) ||
      !await ownsWorkspace(ctx.db, connection.workspaceId, connection.userId)) return false;
  const prior = (await ctx.db.get(checkpointId))?.githubDiscovery;
  // Coalesce with a live run for the same grant and cadence.
  if (prior?.operationId && (prior.leaseUntil ?? 0) > now && prior.connectionRevision === connection.revision &&
      prior.cadenceRevision === cadenceRevision) return false;
  const operationId = crypto.randomUUID();
  const jobId = await ctx.scheduler.runAfter(0, runDiscovery, { checkpointId, operationId });
  await ctx.db.patch(checkpointId, { githubDiscovery: { ...history(prior), operationId, jobId, ownerId: connection.userId,
    connectionRevision: connection.revision, cadenceRevision, leaseUntil: now + discoveryLeaseMs } });
  return true;
}

function history(job: Discovery | undefined) {
  return job ? { lastResult: job.lastResult, lastResultAt: job.lastResultAt, lastCreated: job.lastCreated } : {};
}

/** Fence a pending or running discovery read when its repository cadence stops. */
export async function stopGithubDiscovery(ctx: MutationCtx, row: Checkpoint) {
  const job = row.githubDiscovery;
  if (!job?.operationId) return;
  await cancelPendingJob(ctx, job.jobId);
  await ctx.db.patch(row._id, { githubDiscovery: { ...job, operationId: undefined, jobId: undefined, started: undefined,
    leaseUntil: undefined } });
}

export async function releaseDiscovery(db: DatabaseWriter, row: Checkpoint, result?: DiscoveryResult, created?: number) {
  const job = row.githubDiscovery;
  if (!job) return;
  const now = Date.now();
  await db.patch(row._id, { githubDiscovery: { ...job, operationId: undefined, jobId: undefined, started: undefined,
    leaseUntil: undefined, ...(result && { lastResult: result, lastResultAt: now, lastCreated: created }) } });
}

/** The exact queued run, still authorized for the owner, connection revision, cadence and setting. */
export async function currentDiscovery(db: DatabaseReader, { checkpointId, operationId }: DiscoveryJob) {
  const row = await db.get(checkpointId);
  const job = row?.githubDiscovery;
  if (!row || !job?.operationId || job.operationId !== operationId || !row.stream.startsWith(prefix) ||
      job.leaseUntil === undefined || job.leaseUntil <= Date.now()) return;
  const repository = row.stream.slice(prefix.length);
  const connection = await db.get(row.connectionId);
  if (!connection || connection.provider !== "github" || connection.state !== "active" || connection.githubDiscoveryDisabled ||
      connection.workspaceId !== row.workspaceId || connection.userId !== job.ownerId ||
      connection.revision !== job.connectionRevision || !connection.scopeIds.includes(repository) ||
      !validGrantedScopes("github", connection.requestedScopes, connection.grantedScopes) ||
      !await cadenceAllowsRead(db, connection, repository, { checkpointId, cadenceRevision: job.cadenceRevision }) ||
      !await ownsWorkspace(db, row.workspaceId, connection.userId)) return;
  return { row, job, connection, repository };
}

export type SelectedDiscovery = NonNullable<Awaited<ReturnType<typeof currentDiscovery>>>;

function taskTitle(pr: DiscoveredPullRequest, authored: boolean) {
  // Titles are untrusted display text: strip controls and bound the stored length.
  // Lone surrogates are replaced and the length is cut by code point, so the stored title is always well-formed.
  const cleaned = pr.title.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim();
  const title = Array.from(cleaned).slice(0, titleLength).join("").trim() ||
    "Pull request #" + pr.number;
  return authored ? title : "Review: " + title;
}

function referenceLabel(pr: DiscoveredPullRequest) {
  // The URL was checked against the selected repository; keep GitHub's display casing.
  const [, owner, name] = new URL(pr.url).pathname.split("/");
  return owner + "/" + name + "#" + pr.number;
}

async function hasLink(db: DatabaseReader, workspaceId: Id<"workspaces">, key: string, pr: DiscoveredPullRequest) {
  const [repository, number] = key.split("#");
  const urls = new Set(["https://github.com/" + repository + "/pull/" + number, new URL(pr.url).href]);
  const keyed = await db.query("externalLinks").withIndex("by_workspace_github_pr_removed", q =>
    q.eq("workspaceId", workspaceId).eq("githubPrKey", key).eq("removedAt", undefined)).first();
  if (keyed) return true;
  // Links saved before the derived key existed are matched by their stored URL.
  for (const canonicalUrl of urls) {
    if (await db.query("externalLinks").withIndex("by_workspace_url_removed", q =>
      q.eq("workspaceId", workspaceId).eq("canonicalUrl", canonicalUrl).eq("removedAt", undefined)).first()) return true;
  }
  return false;
}

export function validateDiscoveryPage(records: DiscoveredPullRequest[], repository: string) {
  if (records.length > discoveryPageSize || new Set(records.map(pr => pr.number)).size !== records.length) invalid();
  for (const pr of records) if (!validDiscoveredPullRequest(pr, repository)) invalid();
}

/**
 * Creates at most one Inbox task per newly seen PR that the owner authored.
 * The whole page is validated before the first write. Never completes, closes or archives anything.
 */
export async function applyDiscovery(ctx: MutationCtx, selected: SelectedDiscovery, ownerGithubId: number,
  records: DiscoveredPullRequest[]) {
  const { connection, repository, row, job } = selected;
  validateDiscoveryPage(records, repository);
  const { workspaceId, _id: connectionId } = connection;
  const now = Date.now();
  let created = 0;
  for (const pr of records) {
    if (created >= maxCreatedPerRun) break;
    // Only the owner's own pull requests become tasks; review requests do not.
    const authored = pr.authorId === ownerGithubId;
    if (!authored) continue;
    const key = repository.toLowerCase() + "#" + pr.number;
    const seen = await ctx.db.query("githubDiscoveredPullRequests").withIndex("by_workspace_key", q =>
      q.eq("workspaceId", workspaceId).eq("key", key)).first();
    if (seen) continue;
    if (await hasLink(ctx.db, workspaceId, key, pr)) {
      // Already tracked by hand. Remember it so removing that link later is a dismissal too.
      await ctx.db.insert("githubDiscoveredPullRequests", { workspaceId, connectionId, key, disposition: "existing", createdAt: now });
      continue;
    }
    const publicId = crypto.randomUUID();
    const { target } = await applyTaskDomainCommand(ctx.db, workspaceId,
      { kind: "task.create", publicId, title: taskTitle(pr, authored), status: "inbox" });
    if (target.kind !== "task") invalid();
    await ctx.db.patch(target.id, { source: { kind: "integration", connectionId }, tracksPullRequest: true });
    const task = (await ctx.db.get("tasks", target.id))!;
    const link = await addReference(ctx.db, task, { publicId: crypto.randomUUID(), url: pr.url, label: referenceLabel(pr) }, now);
    await ctx.db.insert("githubDiscoveredPullRequests", { workspaceId, connectionId, key, disposition: "created", taskId: task._id,
      createdAt: now });
    await ctx.db.insert("activityEvents", { workspaceId, publicId: crypto.randomUUID(), createdAt: now,
      actor: { kind: "integration", connectionId }, origin: "integration", action: "github.pr_discovered",
      target, targetPublicId: publicId, afterRevision: 1, outcome: "applied", undoEligible: false,
      reason: authored ? "You opened this pull request." : "Your review was requested on this pull request." });
    created++;
    // Fill in review and merge status through the existing per-link refresh.
    await queueAutomaticGithubRefresh(ctx, (await ctx.db.get(link.target.id))!, connection, repository, row._id, job.cadenceRevision);
  }
  return created;
}
