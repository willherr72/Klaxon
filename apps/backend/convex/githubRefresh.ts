import { getAuthUserId } from "@convex-dev/auth/server";
import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, type DatabaseReader, type DatabaseWriter, type MutationCtx } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { validGrantedScopes } from "./model/connectionPolicy";
import { linkByPublicId } from "./model/referenceStore";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { cadenceAllowsRead, job, jobLifetimeMs, lastConfirmation, manualPrKey, maximumFailures, refreshSources, refreshStatus,
  selectRefreshSource, type AutomaticRefresh } from "./model/githubRefresh";
import { latestSnapshot, linkCandidates, maxLinksPerPage, normalizePrView, prView, snapshotFields } from "./githubSync";
import { currentDirectRead, pullRequestSignals } from "./model/githubPullRequest";
import { githubChecks, githubLane } from "./model/integrations";
import { failureFields, syncFailure } from "./integrationSync";
import { openProviderTokens } from "./model/providerTokens";

const lastDateInstant = 8_640_000_000_000_000;
function deadlineAfter(now: number, delay: number) {
  return Math.min(lastDateInstant, now + delay);
}

const runAction = makeFunctionReference<"action">("githubRefreshAction:run");

async function selection(db: DatabaseReader, link: Doc<"externalLinks">, userId: Id<"users">) {
  const [sources, prior, task] = await Promise.all([refreshSources(db, link.workspaceId, userId, [link]),
    link.githubPullRequest ? db.get(link.githubPullRequest.connectionId) : null, db.get(link.taskId)]);
  if (!task || task.workspaceId !== link.workspaceId || task.status === "archived") return;
  return selectRefreshSource(link, sources, prior);
}

type SelectedSource = NonNullable<Awaited<ReturnType<typeof selection>>>;

function previousJob(link: Doc<"externalLinks">, source: SelectedSource) {
  const {connection, key} = source;
  const prior = link.githubRefreshJob;
  return prior?.connectionId === connection._id && prior.connectionRevision === connection.revision &&
    prior.linkRevision === link.revision && prior.targetKey === key ? prior : undefined;
}

async function enqueue(ctx: MutationCtx, link: Doc<"externalLinks">, source: SelectedSource,
  operationId: string, now: number, automatic?: AutomaticRefresh) {
  const {connection, key} = source;
  const prior = previousJob(link, source);
  const failures = prior && prior.failures < maximumFailures ? prior.failures : 0;
  await ctx.db.patch(link._id, {githubRefreshJob: {connectionId: connection._id, connectionRevision: connection.revision,
    linkRevision: link.revision, ownerId: connection.userId, targetKey: key, failures,
    lastResult: prior?.lastResult, lastResultAt: prior?.lastResultAt,
    lastConfirmedAt: prior?.lastConfirmedAt, operationId, retryAt: deadlineAfter(now, jobLifetimeMs), automatic}});
  await ctx.scheduler.runAfter(0, runAction, {linkId: link._id, operationId});
}

export async function queueAutomaticGithubRefresh(ctx: MutationCtx, link: Doc<"externalLinks">, connection: Doc<"integrationConnections">,
  repository: string, checkpointId: Id<"syncCheckpoints">, cadenceRevision: number): Promise<boolean> {
  const automatic = {checkpointId, cadenceRevision};
  if (!await cadenceAllowsRead(ctx.db, connection, repository, automatic) ||
      !await ownsWorkspace(ctx.db, link.workspaceId, connection.userId)) return false;
  const source = await selection(ctx.db, link, connection.userId);
  if (!source || source.connection._id !== connection._id || source.connection.revision !== connection.revision ||
      source.repository !== repository) return false;
  if ((previousJob(link, source)?.failures ?? 0) >= maximumFailures) return false;
  const now = Date.now();
  if ((await refreshStatus(ctx.db, link, connection, repository, now)).state !== "ready") return false;
  await enqueue(ctx, link, source, crypto.randomUUID(), now, automatic);
  return true;
}

export const request = mutation({
  args: {workspaceId: v.id("workspaces"), taskId: v.id("tasks"), linkPublicId: v.string(), expectedRevision: v.number(),
    connectionPublicId: v.string(), expectedConnectionRevision: v.number(), operationId: v.string()},
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const {workspace} = await authorize(ctx.db, args.workspaceId, userId, "manage");
    const link = await linkByPublicId(ctx.db, workspace._id, args.linkPublicId);
    if (!link || link.taskId !== args.taskId) throw new ConvexError({code: "NOT_FOUND"});
    const source = await selection(ctx.db, link, userId);
    if (!source || source.connection.publicId !== args.connectionPublicId) throw new ConvexError({code: "INTEGRATION_UNAVAILABLE"});
    const connection = source.connection;
    requireExpectedRevision(args.expectedConnectionRevision, connection.revision);
    const receipt = await runOperation(ctx.db, {workspace, actor: {kind: "user", userId}, origin: "app",
      action: "link.refresh_github", operationId: args.operationId, targetPublicId: link.publicId,
      expectedRevision: args.expectedRevision, input: {taskId: args.taskId, connectionPublicId: args.connectionPublicId,
        expectedConnectionRevision: args.expectedConnectionRevision}}, async ({db, now}) => {
      requireExpectedRevision(args.expectedRevision, link.revision);
      const {state, retryAt} = await refreshStatus(db, link, connection, source.repository, now);
      if (state === "cooldown" || state === "exhausted") throw new ConvexError({code: state === "cooldown" ? "SYNC_DEFERRED" : "SYNC_EXHAUSTED",
        ...(retryAt !== undefined ? {retryAt} : {})});
      if (state === "ready") {
        await enqueue(ctx, link, source, args.operationId, now);
      } else if (link.githubRefreshJob?.automatic) {
        // The owner has explicitly requested this read even if the cadence changes before it returns.
        await db.patch(link._id, {githubRefreshJob: {...link.githubRefreshJob, automatic: undefined}});
      }
      return {target: {kind: "external_link", id: link._id}, targetPublicId: link.publicId, revision: link.revision,
        githubRefreshStatus: state === "ready" ? "queued" : "coalesced"};
    });
    return {status: receipt.githubRefreshStatus!};
  },
});

export async function ownsWorkspace(db: DatabaseReader, workspaceId: Id<"workspaces">, userId: Id<"users">) {
  const [workspace, membership] = await Promise.all([db.get(workspaceId),
    db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", workspaceId).eq("userId", userId)).unique()]);
  return workspace?.ownerId === userId && membership?.role === "owner";
}

// Identifies the exact installation token used for an outbound read. A credential-wide
// provider response can remain relevant even when the task link changes mid-request.
export const grant = v.object({workspaceId: v.id("workspaces"), ownerId: v.id("users"), connectionId: v.id("integrationConnections"),
  connectionRevision: v.number(), accountId: v.string(), repository: v.string(), secretId: v.id("integrationSecrets"),
  secretRevision: v.number(), includeChecks: v.optional(v.boolean())});

export async function grantConnection(db: DatabaseReader, proof: Infer<typeof grant>) {
  const source = await db.get(proof.connectionId);
  if (!source || source.workspaceId !== proof.workspaceId || source.userId !== proof.ownerId ||
      source.revision !== proof.connectionRevision || source.accountId !== proof.accountId || source.provider !== "github" ||
      source.state !== "active" || source.secretRef !== proof.secretId || !source.scopeIds.includes(proof.repository) ||
      !validGrantedScopes("github", source.requestedScopes, source.grantedScopes) ||
      source.grantedScopes?.includes("checks:read") !== (proof.includeChecks === true)) return null;
  const [secret, owns] = await Promise.all([db.get(proof.secretId), ownsWorkspace(db, source.workspaceId, source.userId)]);
  return owns && secret?.connectionId === source._id ? {source, secret} : null;
}

async function current(db: DatabaseWriter, args: Infer<typeof job>) {
  const link = await db.get(args.linkId);
  const work = link?.githubRefreshJob;
  if (!link || !work || work.operationId !== args.operationId || work.linkRevision !== link.revision ||
      !work.retryAt || work.retryAt <= Date.now()) return;
  const {ownerId} = work;
  if (!await ownsWorkspace(db, link.workspaceId, ownerId)) return;
  const source = await selection(db, link, ownerId);
  if (source?.connection._id !== work.connectionId || source.connection.revision !== work.connectionRevision || source.key !== work.targetKey) return;
  if (work.automatic && !await cadenceAllowsRead(db, source.connection, source.repository, work.automatic)) {
    // This job consumed its scheduler invocation. Release its lease before the owner can coalesce a manual retry.
    await db.patch(link._id, {githubRefreshJob: {...work, automatic: undefined, operationId: undefined, retryAt: undefined, started: undefined}});
    return;
  }
  return {link, work, ...source};
}

async function pausedByProvider(db: DatabaseWriter, selected: NonNullable<Awaited<ReturnType<typeof current>>>) {
  const retryAt = selected.connection.githubRateLimitedUntil;
  if (!retryAt || retryAt <= Date.now()) return false;
  await db.patch(selected.link._id, {githubRefreshJob: {...selected.work, started: undefined, operationId: undefined, retryAt}});
  return true;
}

export const start = internalMutation({
  args: job.fields,
  handler: async ({db}, args) => {
    const selected = await current(db, args);
    if (!selected || selected.work.started || await pausedByProvider(db, selected)) return null;
    const {connection, link, work, repository, number} = selected;
    const envelope = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
    if (!envelope || envelope._id !== connection.secretRef) return null;
    await db.patch(link._id, {githubRefreshJob: {...work, started: true}});
    const {_id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy} = connection;
    const grant = {workspaceId, ownerId: userId, connectionId: _id, connectionRevision: connection.revision,
      accountId, repository, secretId: envelope._id, secretRevision: envelope.revision,
      includeChecks: connection.grantedScopes?.includes("checks:read") === true};
    return {repository, number, grant, binding: {_id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy},
      envelope: {iv: envelope.iv, sealed: envelope.sealed, revision: envelope.revision}};
  },
});

type Job = Infer<typeof job>;
type Grant = Infer<typeof grant>;
type SelectedJob = NonNullable<Awaited<ReturnType<typeof current>>>;
const renewalLeaseMs = 35_000; // The complete provider exchange is bounded to 30 seconds.

async function retryStartedJob(ctx: MutationCtx, selected: SelectedJob, args: Job, when: number) {
  await ctx.db.patch(selected.link._id, { githubRefreshJob: { ...selected.work, started: undefined } });
  await ctx.scheduler.runAt(when, runAction, args);
}

async function authorizedRead(ctx: MutationCtx, args: Job, proof: Grant, committed?: {iv: string; sealed: string}) {
  const selected = await current(ctx.db, args);
  if (!selected?.work.started || selected.connection._id !== proof.connectionId || selected.repository !== proof.repository ||
      await pausedByProvider(ctx.db, selected)) return;
  const credential = await grantConnection(ctx.db, proof);
  if (!credential) return;
  if (credential.secret.revision !== proof.secretRevision) {
    if (committed) {
      const { secret } = credential;
      return secret.revision === proof.secretRevision + 1 && secret.iv === committed.iv && secret.sealed === committed.sealed
        ? {selected, secret} : undefined;
    }
    // An external replacement increments the connection revision. Only an in-place
    // rotation of the same grant reaches this branch.
    if (credential.secret.revision > proof.secretRevision) await retryStartedJob(ctx, selected, args, Date.now());
    return;
  }
  return {selected, secret: credential.secret};
}

export function holdsRenewal(secret: Doc<"integrationSecrets">, claimId: string) {
  return secret.githubRenewal?.claimId === claimId && secret.githubRenewal.expiresAt > Date.now();
}

export const stillAuthorized = internalMutation({
  args: {...job.fields, grant, claimId: v.optional(v.string())},
  handler: async (ctx, {grant, claimId, ...args}): Promise<boolean> => {
    const authorized = await authorizedRead(ctx, args, grant);
    return !!authorized && (claimId === undefined || holdsRenewal(authorized.secret, claimId));
  },
});

export const claimRenewal = internalMutation({
  args: {...job.fields, grant},
  handler: async (ctx, {grant, ...args}): Promise<string | null> => {
    const authorized = await authorizedRead(ctx, args, grant);
    if (!authorized) return null;
    const {selected, secret} = authorized;
    const now = Date.now();
    if (secret.githubRenewal && secret.githubRenewal.expiresAt > now) {
      // One durable wake preserves the sibling's original operation; idle grants have no jobs.
      await retryStartedJob(ctx, selected, args, secret.githubRenewal.expiresAt);
      return null;
    }
    const claimId = crypto.randomUUID();
    await ctx.db.patch(secret._id, { githubRenewal: {claimId, expiresAt: now + renewalLeaseMs} });
    return claimId;
  },
});

export const commitRenewal = internalMutation({
  args: {...job.fields, grant, claimId: v.string(), iv: v.string(), sealed: v.string()},
  handler: async (ctx, {grant, claimId, iv, sealed, ...args}): Promise<boolean> => {
    const authorized = await authorizedRead(ctx, args, grant, {iv, sealed});
    if (!authorized) return false;
    return commitInstallationRenewal(ctx.db, authorized.selected.connection, authorized.secret, grant.secretRevision, claimId, {iv, sealed});
  },
});

/** Replace an expired installation token with its verified successor under the holder's renewal lease. */
export async function commitInstallationRenewal(db: DatabaseWriter, connection: Doc<"integrationConnections">,
  secret: Doc<"integrationSecrets">, grantedRevision: number, claimId: string, {iv, sealed}: {iv: string; sealed: string}) {
  // A lost reply can replay the identical ciphertext after the claim has been consumed.
  if (secret.revision === grantedRevision + 1) return true;
  if (!holdsRenewal(secret, claimId)) return false;
  const revision = secret.revision + 1;
  const [prior, successor] = await Promise.all([
    openProviderTokens(connection, secret.revision, secret),
    openProviderTokens(connection, revision, {iv, sealed}),
  ]);
  const now = Date.now();
  if (!prior.githubInstallation || !prior.expiresAt || prior.expiresAt > now ||
    !successor.expiresAt || successor.expiresAt <= now || successor.expiresAt > now + 61 * 60_000 ||
    prior.accessToken === successor.accessToken ||
    JSON.stringify(prior.githubInstallation) !== JSON.stringify(successor.githubInstallation)) {
    throw new ConvexError("INVALID_GITHUB_RENEWAL");
  }
  await db.patch(secret._id, {revision, iv, sealed, githubRenewal: undefined});
  return true;
}

const refreshObservation = v.object({...prView.fields, checks: v.optional(v.union(githubChecks, v.null())), headOid: v.optional(v.string()),
  lane: v.optional(githubLane)});

function sameLane(a: Infer<typeof githubLane> | undefined, b: Infer<typeof githubLane> | undefined) {
  return a === b || (!!a && !!b && a.draft === b.draft && a.queued === b.queued && a.approved === b.approved && a.feedback === b.feedback);
}

function reconcileDirectRead(links: Doc<"externalLinks">[], link: Doc<"externalLinks">, connection: Doc<"integrationConnections">,
  repository: string, observation: Infer<typeof refreshObservation>) {
  const row = {...normalizePrView(observation, repository), ...(observation.checks && {checks: observation.checks})};
  // Each link keeps its own direct read, but duplicate links must agree on the
  // versioned baseline for the importer, including the first link on a new task.
  const matching = links.flatMap(({githubPullRequest: pr}) =>
    pr?.connectionId === connection._id && pr.sourceUpdatedAt === row.sourceUpdatedAt ? [pr] : []);
  // The direct projection is complete for the grant. On a newer PR, a PR-only
  // grant retires former checks instead of carrying them to a different version.
  const baseline = latestSnapshot(links, matching[0] ?? row, connection);
  if (baseline.sourceUpdatedAt > row.sourceUpdatedAt) throw new ConvexError("GITHUB_STALE_OBSERVATION");
  if (baseline.state !== row.state) throw new ConvexError("GITHUB_VERSION_CONFLICT");
  if (observation.headOid && matching.some(pr => {
    const head = currentDirectRead(pr, connection)?.head;
    return head && head.oid !== observation.headOid;
  })) throw new ConvexError("GITHUB_VERSION_CONFLICT");

  const prior = link.githubPullRequest;
  const sameVersion = prior?.connectionId === connection._id && prior.sourceUpdatedAt === row.sourceUpdatedAt;
  const signals = sameVersion ? pullRequestSignals(prior, connection) : undefined;
  const previousRead = sameVersion ? currentDirectRead(prior, connection) : undefined;
  // Labels and reviews can change without a newer `updatedAt`, so a lane change alone is a change.
  const changed = !sameVersion || signals?.review !== row.review ||
    (observation.checks !== undefined && signals?.checks !== row.checks) || !sameLane(previousRead?.lane, observation.lane);
  const previousHead = previousRead?.head;
  const head = observation.headOid ? {oid: observation.headOid, checks: row.checks} : previousHead;
  const directRead = {ownerId: connection.userId, connectionRevision: connection.revision, review: row.review, head,
    ...(observation.lane && {lane: observation.lane})};
  return {changed, snapshot: {...snapshotFields(repository, connection._id, baseline), directRead}};
}

export const finish = internalMutation({
  args: {...job.fields, grant, claimId: v.optional(v.string()), outcome: v.union(v.object({kind: v.literal("success"), observation: refreshObservation}), v.object({kind: v.literal("unavailable")}), syncFailure)},
  handler: async (ctx, {outcome, grant, claimId, ...args}) => {
    const credential = await grantConnection(ctx.db, grant);
    if (!credential) return;
    const {source: connection, secret} = credential;
    const selected = await current(ctx.db, args);
    const now = Date.now();
    if (secret.revision !== grant.secretRevision) {
      if (secret.revision > grant.secretRevision && selected?.work.started && selected.connection._id === connection._id &&
          selected.repository === grant.repository) await retryStartedJob(ctx, selected, args, now);
      return;
    }
    if (claimId !== undefined) {
      if (!holdsRenewal(secret, claimId)) return;
      await ctx.db.patch(secret._id, {githubRenewal: undefined});
    }
    if (outcome.kind === "rate_limited") {
      const hint = outcome.retryAfterMs ?? 0;
      if (!Number.isSafeInteger(hint) || hint < 0) throw new ConvexError("INVALID_RETRY_DELAY");
      outcome = {...outcome, retryAfterMs: Math.min(hint, lastDateInstant - now)};
      const until = Math.max(connection.githubRateLimitedUntil ?? 0, deadlineAfter(now, Math.max(30_000, outcome.retryAfterMs!)));
      await ctx.db.patch(connection._id, {githubRateLimitedUntil: until});
    } else if (outcome.kind === "unauthorized") {
      await ctx.db.patch(connection._id, {state: "reauthorization_required", revision: connection.revision + 1, updatedAt: now});
    }
    if (!selected?.work.started || selected.connection._id !== connection._id || selected.repository !== grant.repository) return;
    if (outcome.kind !== "unauthorized" && outcome.kind !== "rate_limited" && await pausedByProvider(ctx.db, selected)) return;
    const {link, work, repository, key, number} = selected;
    const next = {connectionId: connection._id, connectionRevision: connection.revision, linkRevision: link.revision,
      ownerId: work.ownerId, targetKey: key, failures: 0, lastResultAt: now, retryAt: deadlineAfter(now, 30_000)};
    if (outcome.kind === "success") {
      const {observation} = outcome;
      if (observation.number !== number || observation.reviewDecision === undefined) throw new ConvexError("INVALID_GITHUB_OBSERVATION");
      const hasChecks = observation.checks !== undefined;
      if (hasChecks !== (grant.includeChecks === true) || hasChecks !== (observation.headOid !== undefined) ||
          (observation.headOid !== undefined && !/^[0-9a-f]{40}$/.test(observation.headOid))) {
        throw new ConvexError("INVALID_GITHUB_OBSERVATION");
      }
      const candidates = await linkCandidates(ctx.db, link.workspaceId, key, maxLinksPerPage);
      // A legacy link with mixed-case URL or subpath can predate the derived-key index.
      if (!candidates.some(candidate => candidate._id === link._id)) {
        if (candidates.length === maxLinksPerPage) throw new ConvexError("GITHUB_LINK_LIMIT");
        candidates.push(link);
      }
      const samePr = candidates.filter(candidate => manualPrKey(candidate) === key);
      const {changed, snapshot} = reconcileDirectRead(samePr, link, connection, repository, observation);
      if (changed) next.linkRevision++;
      await ctx.db.patch(link._id, {githubPrKey: key, githubPullRequest: snapshot,
        ...(changed && {revision: next.linkRevision, updatedAt: now}), githubRefreshJob: {...next, lastResult: "confirmed"}});
    } else {
      const failure = failureFields(outcome.kind === "unavailable" ? {kind: "transient"} : outcome, work.failures, now);
      const failures = failure.consecutiveFailures ?? 0;
      const retryAt = failures >= maximumFailures
        ? Math.min(lastDateInstant, Math.max(failure.retryAt ?? 0, deadlineAfter(now, 86_400_000)))
        : failure.retryAt === undefined ? undefined : Math.min(lastDateInstant, failure.retryAt);
      await ctx.db.patch(link._id, {githubRefreshJob: {...next, failures, retryAt, lastConfirmedAt: lastConfirmation(work),
        lastResult: outcome.kind === "unauthorized" ? "unavailable" : outcome.kind}});
    }
  },
});
