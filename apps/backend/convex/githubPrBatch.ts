import { ConvexError, type Infer, v } from "convex/values";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { commitInstallationRenewal, grant, grantConnection, holdsRenewal, refreshObservation } from "./githubRefresh";
import { syncFailure } from "./integrationSync";
import { batchReadLimit } from "./model/githubRefreshReader";
import { applyObservations, currentBatch, releaseBatch, trackedPullRequests, type BatchJob } from "./model/githubPrBatch";

/** The batched pull request read's database steps. The action is githubPrBatchAction.ts. */

const job = { checkpointId: v.id("syncCheckpoints"), operationId: v.string() };
const lastDateInstant = 8_640_000_000_000_000;
type Grant = Infer<typeof grant>;

/** Claims the read and returns the numbers to read with the sealed credential, or null when there is nothing to do. */
export const start = internalMutation({
  args: job,
  handler: async (ctx, args) => {
    const selected = await currentBatch(ctx.db, args);
    if (!selected || selected.job.started) return null;
    const { connection, repository } = selected;
    if ((connection.githubRateLimitedUntil ?? 0) > Date.now()) {
      await releaseBatch(ctx, selected, "rate_limited");
      return null;
    }
    const envelope = await ctx.db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
    if (!envelope || envelope._id !== connection.secretRef) {
      await releaseBatch(ctx, selected, "unavailable");
      return null;
    }
    const numbers = await trackedPullRequests(ctx.db, connection, repository);
    if (!numbers.length) {
      await releaseBatch(ctx, selected, "success");
      return null;
    }
    await ctx.db.patch(selected.row._id, { githubBatch: { ...selected.job, started: true } });
    const { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } = connection;
    return { repository, numbers,
      grant: { workspaceId, ownerId: userId, connectionId: _id, connectionRevision: connection.revision, accountId, repository,
        secretId: envelope._id, secretRevision: envelope.revision, includeChecks: connection.grantedScopes?.includes("checks:read") === true },
      binding: { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy },
      envelope: { iv: envelope.iv, sealed: envelope.sealed, revision: envelope.revision } };
  },
});

async function authorizedRead(ctx: MutationCtx, args: BatchJob, proof: Grant, committed?: { iv: string; sealed: string }) {
  const selected = await currentBatch(ctx.db, args);
  if (!selected?.job.started || selected.connection._id !== proof.connectionId || selected.repository !== proof.repository) return;
  const credential = await grantConnection(ctx.db, proof);
  if (!credential) return;
  const { secret } = credential;
  if (secret.revision === proof.secretRevision) return { selected, secret };
  // Only this run's own renewal may move the secret on; any other rotation ends the run.
  if (committed && secret.revision === proof.secretRevision + 1 && secret.iv === committed.iv && secret.sealed === committed.sealed) {
    return { selected, secret };
  }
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
      // Another read is renewing the same installation token. The next look at the page reads again.
      await releaseBatch(ctx, selected, "transient");
      return null;
    }
    const claimId = crypto.randomUUID();
    await ctx.db.patch(secret._id, { githubRenewal: { claimId, expiresAt: now + 35_000 } });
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

const outcome = v.union(
  v.object({ kind: v.literal("success"), observations: v.array(refreshObservation), missing: v.array(v.number()) }),
  v.object({ kind: v.literal("unavailable") }),
  syncFailure,
);

export const finish = internalMutation({
  args: { ...job, grant, claimId: v.optional(v.string()), outcome },
  handler: async (ctx, { grant, claimId, outcome, ...args }) => {
    const credential = await grantConnection(ctx.db, grant);
    if (!credential) return;
    const { source: connection, secret } = credential;
    const now = Date.now();
    if (claimId !== undefined) {
      if (!holdsRenewal(secret, claimId)) return;
      await ctx.db.patch(secret._id, { githubRenewal: undefined });
    }
    if (outcome.kind === "rate_limited") {
      const hint = outcome.retryAfterMs ?? 0;
      if (!Number.isSafeInteger(hint) || hint < 0) throw new ConvexError("INVALID_RETRY_DELAY");
      const until = Math.max(connection.githubRateLimitedUntil ?? 0, Math.min(lastDateInstant, now + Math.max(30_000, hint)));
      await ctx.db.patch(connection._id, { githubRateLimitedUntil: until });
    } else if (outcome.kind === "unauthorized") {
      await ctx.db.patch(connection._id, { state: "reauthorization_required", revision: connection.revision + 1, updatedAt: now });
    }
    const selected = await currentBatch(ctx.db, args);
    if (!selected?.job.started || selected.connection._id !== connection._id || selected.repository !== grant.repository) {
      // The grant changed under the read (rate limit, reauthorization or a new connection revision): end it quietly.
      const row = await ctx.db.get(args.checkpointId);
      if (row?.githubBatch?.operationId === args.operationId) {
        await releaseBatch(ctx, { row, connection, repository: grant.repository }, outcome.kind === "success" ? "unavailable" : outcome.kind);
      }
      return;
    }
    if (secret.revision !== grant.secretRevision) {
      await releaseBatch(ctx, selected, "transient");
      return;
    }
    if (outcome.kind !== "success") {
      await releaseBatch(ctx, selected, outcome.kind);
      return;
    }
    const { observations, missing } = outcome;
    const numbers = [...observations.map(observation => observation.number), ...missing];
    if (numbers.length > batchReadLimit || new Set(numbers).size !== numbers.length) throw new ConvexError("INVALID_GITHUB_OBSERVATION");
    for (const observation of observations) {
      const hasChecks = observation.checks !== undefined;
      if (observation.reviewDecision === undefined || hasChecks !== (grant.includeChecks === true) ||
          hasChecks !== (observation.headOid !== undefined) ||
          (observation.headOid !== undefined && !/^[0-9a-f]{40}$/.test(observation.headOid))) {
        throw new ConvexError("INVALID_GITHUB_OBSERVATION");
      }
    }
    await applyObservations(ctx, selected, observations);
    await releaseBatch(ctx, selected, "success");
  },
});

/** Ends a read whose action failed before it could report, so the next look at the page can read again. */
export const abandon = internalMutation({
  args: job,
  handler: async (ctx, args) => {
    const selected = await currentBatch(ctx.db, args);
    if (selected) await releaseBatch(ctx, selected, "unavailable");
  },
});
