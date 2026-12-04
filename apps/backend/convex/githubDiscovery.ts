import { ConvexError, type Infer, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { owned } from "./connections";
import { commitInstallationRenewal, grant, grantConnection, holdsRenewal } from "./githubRefresh";
import { applyDiscovery, currentDiscovery, releaseDiscovery, type DiscoveryJob } from "./model/githubDiscovery";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { openProviderTokens } from "./model/providerTokens";

const lastDateInstant = 8_640_000_000_000_000;
const renewalLeaseMs = 35_000; // The complete provider exchange is bounded to 30 seconds.
const job = { checkpointId: v.id("syncCheckpoints"), operationId: v.string() };
const target = { workspaceId: v.id("workspaces"), publicId: v.string() };
const discovered = v.object({
  number: v.number(), url: v.string(), title: v.string(), updatedAt: v.string(),
  authorId: v.union(v.number(), v.null()), reviewerIds: v.array(v.number()),
});
const outcome = v.union(
  v.object({ kind: v.literal("success"), records: v.array(discovered) }),
  v.object({ kind: v.union(v.literal("unauthorized"), v.literal("unavailable"), v.literal("transient"), v.literal("malformed")) }),
  v.object({ kind: v.literal("rate_limited"), retryAfterMs: v.optional(v.number()) }),
);
type Grant = Infer<typeof grant>;

function requireGithub(connection: Doc<"integrationConnections">) {
  if (connection.provider !== "github") throw new ConvexError({ code: "CONNECTION_UNAVAILABLE" });
}

/** Owner-only. Discovery is on by default for a GitHub connection; this turns it off or back on. */
export const setEnabled = mutation({
  args: { ...target, operationId: v.string(), expectedRevision: v.number(), enabled: v.boolean() },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, enabled }) => {
    const { workspace, userId, connection } = await owned(ctx, workspaceId, publicId);
    requireGithub(connection);
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.setGithubDiscovery",
      targetPublicId: publicId, operationId, expectedRevision, input: { enabled } }, async ({ db }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      // A queued or running read rechecks this flag before it writes anything.
      await db.patch(connection._id, { githubDiscoveryDisabled: enabled ? undefined : true });
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision,
        revision: expectedRevision };
    });
  },
});

/** Owner-only discovery setting and the last result for each selected repository. */
export const status = query({
  args: target,
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    requireGithub(connection);
    const now = Date.now();
    const repositories = await Promise.all(connection.scopeIds.slice(0, 64).map(async repository => {
      const row = await ctx.db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
        q.eq("workspaceId", workspaceId).eq("connectionId", connection._id).eq("stream", "github:auto:" + repository)).unique();
      const discovery = row?.githubDiscovery;
      return { repository, running: !!discovery?.operationId && (discovery.leaseUntil ?? 0) > now,
        ...(discovery?.lastResult && { lastResult: discovery.lastResult, lastResultAt: discovery.lastResultAt,
          lastCreated: discovery.lastCreated ?? 0 }) };
    }));
    return { enabled: !connection.githubDiscoveryDisabled, repositories };
  },
});

async function release(ctx: MutationCtx, args: DiscoveryJob, result?: Parameters<typeof releaseDiscovery>[2], created?: number) {
  const row = await ctx.db.get(args.checkpointId);
  if (row?.githubDiscovery?.operationId === args.operationId) await releaseDiscovery(ctx.db, row, result, created);
}

export const start = internalMutation({
  args: job,
  handler: async (ctx, args) => {
    const selected = await currentDiscovery(ctx.db, args);
    if (!selected) {
      await release(ctx, args);
      return null;
    }
    const { row, job: work, connection, repository } = selected;
    if (work.started) return null;
    const envelope = await ctx.db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
    if ((connection.githubRateLimitedUntil ?? 0) > Date.now() || !envelope || envelope._id !== connection.secretRef) {
      await releaseDiscovery(ctx.db, row);
      return null;
    }
    await ctx.db.patch(row._id, { githubDiscovery: { ...work, started: true } });
    const { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } = connection;
    const proof: Grant = { workspaceId, ownerId: userId, connectionId: _id, connectionRevision: connection.revision, accountId,
      repository, secretId: envelope._id, secretRevision: envelope.revision,
      includeChecks: connection.grantedScopes?.includes("checks:read") === true };
    return { repository, grant: proof, binding: { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy },
      envelope: { iv: envelope.iv, sealed: envelope.sealed, revision: envelope.revision } };
  },
});

async function authorizedRead(ctx: MutationCtx, args: DiscoveryJob, proof: Grant, committed?: { iv: string; sealed: string }) {
  const selected = await currentDiscovery(ctx.db, args);
  if (!selected?.job.started || selected.connection._id !== proof.connectionId || selected.repository !== proof.repository) return;
  const credential = await grantConnection(ctx.db, proof);
  if (!credential) return;
  const { secret } = credential;
  if (secret.revision !== proof.secretRevision) {
    if (committed && secret.revision === proof.secretRevision + 1 && secret.iv === committed.iv && secret.sealed === committed.sealed) {
      return { selected, secret };
    }
    // Another reader rotated the token. The next interval reads with the successor.
    if (!committed) await releaseDiscovery(ctx.db, selected.row, "transient");
    return;
  }
  return { selected, secret };
}

export const stillAuthorized = internalMutation({
  args: { ...job, grant, claimId: v.optional(v.string()) },
  handler: async (ctx, { grant, claimId, ...args }): Promise<boolean> => {
    const authorized = await authorizedRead(ctx, args, grant);
    return !!authorized && (claimId === undefined || holdsRenewal(authorized.secret, claimId));
  },
});

export const claimRenewal = internalMutation({
  args: { ...job, grant },
  handler: async (ctx, { grant, ...args }): Promise<string | null> => {
    const authorized = await authorizedRead(ctx, args, grant);
    if (!authorized) return null;
    const { selected, secret } = authorized;
    const now = Date.now();
    if (secret.githubRenewal && secret.githubRenewal.expiresAt > now) {
      // A link refresh is renewing this grant. Discovery waits for the next interval.
      await releaseDiscovery(ctx.db, selected.row, "transient");
      return null;
    }
    const claimId = crypto.randomUUID();
    await ctx.db.patch(secret._id, { githubRenewal: { claimId, expiresAt: now + renewalLeaseMs } });
    return claimId;
  },
});

export const commitRenewal = internalMutation({
  args: { ...job, grant, claimId: v.string(), iv: v.string(), sealed: v.string() },
  handler: async (ctx, { grant, claimId, iv, sealed, ...args }): Promise<boolean> => {
    const authorized = await authorizedRead(ctx, args, grant, { iv, sealed });
    if (!authorized) return false;
    return commitInstallationRenewal(ctx.db, authorized.selected.connection, authorized.secret, grant.secretRevision, claimId, { iv, sealed });
  },
});

export const finish = internalMutation({
  args: { ...job, grant, claimId: v.optional(v.string()), outcome },
  handler: async (ctx, { grant, claimId, outcome, ...args }): Promise<{ created: number } | null> => {
    const credential = await grantConnection(ctx.db, grant);
    const selected = await currentDiscovery(ctx.db, args);
    const current = selected?.job.started && selected.connection._id === grant.connectionId &&
      selected.repository === grant.repository ? selected : undefined;
    if (!credential) {
      if (current) await releaseDiscovery(ctx.db, current.row, "unavailable");
      else await release(ctx, args);
      return null;
    }
    const { source: connection, secret } = credential;
    if (secret.revision !== grant.secretRevision) {
      if (current) await releaseDiscovery(ctx.db, current.row, "transient");
      else await release(ctx, args);
      return null;
    }
    const now = Date.now();
    if (outcome.kind === "rate_limited") {
      const hint = outcome.retryAfterMs ?? 0;
      if (!Number.isSafeInteger(hint) || hint < 0) throw new ConvexError("INVALID_RETRY_DELAY");
      // The installation's limit is shared with link refreshes. Back off at least 30 seconds.
      // Recorded for any current grant, even a stale run: the backoff only ever moves later.
      const until = Math.max(connection.githubRateLimitedUntil ?? 0, Math.min(lastDateInstant, now + Math.max(30_000, hint)));
      await ctx.db.patch(connection._id, { githubRateLimitedUntil: until });
    }
    if (claimId !== undefined) {
      if (!holdsRenewal(secret, claimId)) {
        if (current) await releaseDiscovery(ctx.db, current.row, outcome.kind === "rate_limited" ? "rate_limited" : "transient");
        else await release(ctx, args);
        return null;
      }
      await ctx.db.patch(secret._id, { githubRenewal: undefined });
    }
    if (!current) {
      // A withdrawn run still holds its lease; free it so status does not report it as running.
      await release(ctx, args);
      return null;
    }
    if (outcome.kind !== "success") {
      await releaseDiscovery(ctx.db, current.row, outcome.kind === "unauthorized" ? "unavailable" : outcome.kind);
      return null;
    }
    // Relevance is decided by the GitHub user sealed into this grant, never by the response.
    const tokens = await openProviderTokens(connection, secret.revision, secret);
    const ownerGithubId = tokens.githubInstallation?.userId ?? tokens.githubUser?.id;
    if (!ownerGithubId) {
      await releaseDiscovery(ctx.db, current.row, "unavailable");
      return null;
    }
    const created = await applyDiscovery(ctx, current, ownerGithubId, outcome.records);
    await releaseDiscovery(ctx.db, (await ctx.db.get(current.row._id))!, "success", created);
    return { created };
  },
});

/**
 * Marks the tasks discovery created before `tracksPullRequest` existed, so they leave the Backlog.
 * Run with each workspace ID until it returns isDone. Each call reads up to 100 discovery records
 * and keeps task revisions unchanged: the marker only selects which list shows the task.
 */
export const backfillTrackedPullRequests = internalMutation({
  args: { workspaceId: v.id("workspaces"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { workspaceId, cursor }) => {
    const result = await ctx.db.query("githubDiscoveredPullRequests").withIndex("by_workspace_key", q =>
      q.eq("workspaceId", workspaceId)).paginate({ numItems: 100, cursor });
    let updated = 0;
    for (const seen of result.page) {
      if (seen.disposition !== "created" || !seen.taskId) continue;
      const task = await ctx.db.get("tasks", seen.taskId);
      if (!task || task.workspaceId !== workspaceId || task.tracksPullRequest) continue;
      await ctx.db.patch(task._id, { tracksPullRequest: true });
      updated++;
    }
    return { updated, cursor: result.continueCursor, isDone: result.isDone };
  },
});
