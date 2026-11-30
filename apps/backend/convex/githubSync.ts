import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { internalMutation, type DatabaseReader, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { currentDirectRead, githubPrKey, manualReference, parseGithubTimestamp } from "./model/githubPullRequest";
import { validRepository } from "./model/connectionPolicy";
import { githubChecks, githubReview } from "./model/integrations";

const scope = { workspaceId: v.id("workspaces"), connectionId: v.id("integrationConnections"),
  expectedConnectionRevision: v.number(), repository: v.string() };
const record = v.object({
  number: v.number(), sourceUpdatedAt: v.number(),
  state: v.union(v.literal("open"), v.literal("closed"), v.literal("merged"), v.literal("removed")),
  review: v.optional(githubReview),
  checks: v.optional(githubChecks),
});
const page = v.object({ ...scope, accountId: v.string(), expectedCheckpointRevision: v.number(),
  cursor: v.union(v.null(), v.string()), records: v.array(record) });
const reviewDecision = { REVIEW_REQUIRED: "required", CHANGES_REQUESTED: "changes_requested", APPROVED: "approved" } as const;
const lifecycle = { OPEN: "open", CLOSED: "closed", MERGED: "merged" } as const;
type PrViewSelection = {review: boolean; checks: boolean};
export const prView = v.object({
  number: v.number(), url: v.string(), updatedAt: v.string(),
  state: v.union(v.literal("OPEN"), v.literal("CLOSED"), v.literal("MERGED")),
  reviewDecision: v.optional(v.union(v.literal(""), v.null(), v.literal("REVIEW_REQUIRED"),
    v.literal("CHANGES_REQUESTED"), v.literal("APPROVED"))),
});
const maxRecords = 50;
export const maxLinksPerPage = 200;
const checkpointRead = makeFunctionReference<"query">("integrationSync:read");
const checkpointWrite = makeFunctionReference<"mutation">("integrationSync:record");

export async function linkCandidates(db: DatabaseReader, workspaceId: Id<"workspaces">, key: string, remaining: number) {
  const [repo, number] = key.split("#");
  const base = "https://github.com/" + repo + "/pull/" + number;
  const [indexed, legacy] = await Promise.all([
    db.query("externalLinks").withIndex("by_workspace_github_pr_removed", q =>
      q.eq("workspaceId", workspaceId).eq("githubPrKey", key).eq("removedAt", undefined)).take(remaining + 1),
    db.query("externalLinks").withIndex("by_workspace_url_removed", q =>
      q.eq("workspaceId", workspaceId).eq("canonicalUrl", base).eq("removedAt", undefined)).take(remaining + 1),
  ]);
  const links = new Map([...indexed, ...legacy].map(link => [link._id,link]));
  if (links.size > remaining) throw new ConvexError("GITHUB_LINK_LIMIT");
  return [...links.values()];
}

export function latestSnapshot(links: Doc<"externalLinks">[], incoming: Infer<typeof record>, connection: Doc<"integrationConnections">,
  selection?: PrViewSelection) {
  let newestStored: Doc<"externalLinks">["githubPullRequest"];
  for (const { githubPullRequest: pr } of links) {
    if (pr?.connectionId === connection._id && (!newestStored || pr.sourceUpdatedAt > newestStored.sourceUpdatedAt)) {
      newestStored = pr;
    }
  }
  let latest = incoming;
  if (newestStored && newestStored.sourceUpdatedAt > incoming.sourceUpdatedAt) {
    latest = newestStored;
  } else if (selection && newestStored?.sourceUpdatedAt === incoming.sourceUpdatedAt) {
    // At the same watermark, only selected fields can contradict the stored snapshot.
    latest = { ...incoming, review: selection.review ? incoming.review : newestStored.review,
      checks: selection.checks ? incoming.checks : newestStored.checks };
  }
  // A newer snapshot on another link resolves disagreements about older versions.
  if (links.some(({githubPullRequest: pr}) => pr?.connectionId === connection._id &&
    pr.sourceUpdatedAt === latest.sourceUpdatedAt &&
    (pr.state !== latest.state || pr.checks !== latest.checks || pr.review !== latest.review))) {
    throw new ConvexError("GITHUB_VERSION_CONFLICT");
  }
  // One stored timestamp covers every signal. A newer partial observation
  // cannot erase an unselected domain or re-date its previously known value.
  if (selection && newestStored && incoming.sourceUpdatedAt > newestStored.sourceUpdatedAt && links.some(({ githubPullRequest: pr }) => {
    if (pr?.connectionId !== connection._id || pr.sourceUpdatedAt !== newestStored.sourceUpdatedAt) return false;
    const supersededRead = currentDirectRead(pr, connection);
    return (!selection.checks && (pr.checks || supersededRead?.head?.checks)) ||
      (!selection.review && (pr.review || supersededRead?.review));
  })) {
    throw new ConvexError("INCOMPLETE_GITHUB_OBSERVATION");
  }
  return latest;
}

export function snapshotFields(repository: string, connectionId: Id<"integrationConnections">, latest: Infer<typeof record>) {
  const {number, sourceUpdatedAt, state, review, checks} = latest;
  return {connectionId, repository, number, sourceUpdatedAt, state, review, checks};
}

// Each record is a normalized full snapshot or a tombstone. Its source watermark
// covers the entire snapshot, including review/check observations.
async function applyRecords(ctx: MutationCtx, { repository, accountId, records, cursor, ...args }: Infer<typeof page>,
  selection?: PrViewSelection) {
  if (!validRepository(repository) || records.length > maxRecords || new Set(records.map(row => row.number)).size !== records.length) {
    throw new ConvexError("INVALID_GITHUB_PAGE");
  }
  const {revision} = await ctx.runMutation(checkpointWrite, {...args, stream:"pull_requests", scopeId:repository,
    outcome:{kind:"success",cursor}}) as {revision:number};
  const connection = await ctx.db.get("integrationConnections", args.connectionId);
  if (!connection || connection.accountId !== accountId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  const disconnectedSources = new Map<Id<"integrationConnections">, boolean>();
  let inspected = 0, updatedLinks = 0;
  for (const row of records) {
    if (!Number.isSafeInteger(row.number) || row.number <= 0 || !Number.isSafeInteger(row.sourceUpdatedAt) || row.sourceUpdatedAt < 0 ||
        (row.state === "removed" && (row.review || row.checks))) throw new ConvexError("INVALID_GITHUB_PAGE");
    if (row.checks && !connection?.grantedScopes?.includes("checks:read")) throw new ConvexError("GITHUB_CHECKS_SCOPE");
    const key = repository.toLowerCase() + "#" + row.number;
    const candidates = await linkCandidates(ctx.db, args.workspaceId, key, maxLinksPerPage - inspected);
    inspected += candidates.length;
    const links = candidates.filter(manualReference);
    const latest = latestSnapshot(links, row, connection, selection);
    for (const link of links) {
      const prior = link.githubPullRequest;
      if (prior && prior.connectionId !== args.connectionId) {
        if (!disconnectedSources.has(prior.connectionId)) {
          const source = await ctx.db.get("integrationConnections", prior.connectionId);
          disconnectedSources.set(prior.connectionId, source?.workspaceId === args.workspaceId &&
            source.provider === "github" && source.state === "disconnected");
        }
        if (!disconnectedSources.get(prior.connectionId)) continue;
      } else if (prior?.sourceUpdatedAt === latest.sourceUpdatedAt) continue;
      await ctx.db.patch(link._id, {githubPrKey: key, githubPullRequest: snapshotFields(repository, args.connectionId, latest),
        revision: link.revision + 1, updatedAt: Date.now()});
      updatedLinks++;
    }
  }
  return {revision,updatedLinks};
}

export const applyPage = internalMutation({
  args: page.fields,
  handler: (ctx, args) => applyRecords(ctx, args),
});

export function normalizePrView(observation: Infer<typeof prView>, repository: string): Infer<typeof record> {
  if (observation.url.toLowerCase() !== "https://github.com/" + repository.toLowerCase() + "/pull/" + observation.number) {
    throw new ConvexError("INVALID_GITHUB_OBSERVATION");
  }
  const sourceUpdatedAt = parseGithubTimestamp(observation.updatedAt);
  if (sourceUpdatedAt === undefined) throw new ConvexError("INVALID_GITHUB_OBSERVATION");
  return { number: observation.number, state: lifecycle[observation.state], sourceUpdatedAt,
    ...(observation.reviewDecision && { review: reviewDecision[observation.reviewDecision] }) };
}

export const applyPrView = internalMutation({
  args: { ...scope, accountId: v.string(), expectedCheckpointRevision: v.number(),
    requestCursor: v.union(v.null(), v.string()), cursor: v.union(v.null(), v.string()), observation: prView },
  handler: async (ctx, { requestCursor, observation, ...args }) => {
    const checkpoint = await ctx.runQuery(checkpointRead, { workspaceId: args.workspaceId, connectionId: args.connectionId,
      expectedConnectionRevision: args.expectedConnectionRevision, stream: "pull_requests", scopeId: args.repository });
    if (checkpoint.cursor !== requestCursor || (requestCursor !== null && requestCursor === args.cursor)) {
      throw new ConvexError("GITHUB_CHECKPOINT_CONFLICT");
    }
    const row = normalizePrView(observation, args.repository);
    return applyRecords(ctx, { ...args, records: [row] }, {review: observation.reviewDecision !== undefined, checks: false});
  },
});

// Run to isDone on an upgraded/restored workspace before the next full refresh.
// Changing this derived key leaves the manual URL, revision, and label intact.
export const backfillLinks = internalMutation({
  args: {...scope,cursor:v.union(v.string(),v.null())},
  handler: async (ctx, {repository,cursor,...args}) => {
    if (!validRepository(repository)) throw new ConvexError("INVALID_GITHUB_PAGE");
    await ctx.runQuery(checkpointRead, {...args, stream:"pull_requests", scopeId:repository});
    const result = await ctx.db.query("externalLinks").withIndex("by_workspace_removed_task", q =>
      q.eq("workspaceId",args.workspaceId).eq("removedAt",undefined)).paginate({numItems:100,cursor});
    let updated = 0;
    for (const link of result.page) {
      if (!manualReference(link) || !link.canonicalUrl || link.githubPrKey || !URL.canParse(link.canonicalUrl)) continue;
      const key = githubPrKey(new URL(link.canonicalUrl));
      if (!key || !key.startsWith(repository.toLowerCase() + "#")) continue;
      await ctx.db.patch(link._id, {githubPrKey:key});
      updated++;
    }
    return {updated, cursor:result.continueCursor, isDone:result.isDone};
  },
});
