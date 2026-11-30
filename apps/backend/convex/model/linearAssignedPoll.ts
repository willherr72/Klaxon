import { ConvexError, type Infer } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, type ActionCtx } from "../_generated/server";
import { maximumAutomaticDelayMs } from "../integrationSync";
import { pageScope, validateLinearChange } from "../linearSync";
import { assignedIssuesPage } from "./linearAssignedIssues";
import { deferQueuedRead } from "./integrationCadenceJobs";
import { LinearRenewalRateLimit } from "./linearOAuth";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "./providerTokens";

type ReadResult = { kind: "page"; graphPage: unknown } | { kind: "rate_limited"; retryAfterMs?: number } |
  { kind: "unauthorized" } | { kind: "transient" };
export type ReadAssignedIssues = (request: { accountId: string; teamId: string; after: string | null; first: 50 },
  accessToken: string) => Promise<ReadResult>;
type RenewAuthorization = (refreshToken: string, accountId: string) => Promise<ProviderTokens>;
type Scope = Infer<typeof pageScope>;
type Failure = Exclude<ReadResult, { kind: "page" }>;
type PollResult = { state: "applied"; revision: number; hasNextPage: boolean } | { state: "changed" } |
  { state: Failure["kind"]; revision: number } | { state: "deferred" | "exhausted"; retryAt: number | null };

async function readPage(read: ReadAssignedIssues, accountId: string, teamId: string, cursor: string | null,
  accessToken: string): Promise<Failure | { kind: "page"; page: ReturnType<typeof assignedIssuesPage> }> {
  try {
    const response = await read({ accountId, teamId, after: cursor, first: 50 }, accessToken);
    if (response.kind === "rate_limited") {
      const delay = response.retryAfterMs;
      if (delay !== undefined && (!Number.isSafeInteger(delay) || delay < 0 || !Number.isSafeInteger(Date.now() + delay))) {
        return { kind: "transient" };
      }
      return { kind: "rate_limited", retryAfterMs: delay };
    }
    if (response.kind === "unauthorized") return { kind: "unauthorized" };
    if (response.kind !== "page") return { kind: "transient" };
    const page = assignedIssuesPage(response.graphPage, teamId, cursor);
    if (page.viewerId !== accountId) return { kind: "transient" };
    for (const change of page.changes) validateLinearChange(change, teamId);
    return { kind: "page", page };
  } catch {
    // Discard provider error bodies and partial pages. A retry keeps the same cursor.
    return { kind: "transient" };
  }
}

async function recordFailure(ctx: ActionCtx, { teamId, ...address }: Scope, outcome: Failure,
  expectedSecretRevision?: number): Promise<PollResult> {
  try {
    const { revision } = await ctx.runMutation(internal.integrationSync.record, { ...address,
      scopeId: teamId, stream: "assigned_issues", outcome, expectedSecretRevision });
    return { state: outcome.kind, revision };
  } catch (error) {
    if (error instanceof ConvexError && error.data === "INTEGRATION_SECRET_CHANGED") return { state: "changed" };
    throw error;
  }
}

async function renewCredential(ctx: ActionCtx, scope: Scope, renew: RenewAuthorization, refreshToken: string,
  binding: Parameters<typeof sealProviderTokens>[0], expectedSecretRevision: number, rejected: boolean) {
  const { workspaceId, connectionId, expectedConnectionRevision } = scope;
  const claim = { workspaceId, connectionId, expectedConnectionRevision, expectedSecretRevision, claimId: crypto.randomUUID() };
  const result = await ctx.runMutation(internal.integrationSecrets.claimLinearRenewal, { ...claim, ...(rejected && { rejected: true as const }) });
  if (result.state === "busy") {
    const delay = result.retryAt - Date.now();
    if (delay > maximumAutomaticDelayMs) return { state: "rate_limited" as const, retryAfterMs: delay };
    await ctx.runMutation(internal.integrationSync.rescheduleLinearPoll, { ...scope, retryAt: result.retryAt });
    return result;
  }
  if (result.state !== "claimed") return result;
  let envelope: Awaited<ReturnType<typeof sealProviderTokens>>;
  try {
    const successor = await renew(refreshToken, binding.accountId);
    envelope = await sealProviderTokens(binding, expectedSecretRevision + 1, successor);
  } catch (error) {
    if (error instanceof LinearRenewalRateLimit) {
      const hold = await ctx.runMutation(internal.integrationSecrets.deferLinearRenewal, { ...claim, retryAfterMs: error.retryAfterMs });
      if (hold.state === "changed") return hold;
      return { state: "rate_limited" as const, retryAfterMs: error.retryAfterMs };
    }
    // A failed request can already have consumed the refresh token.
    return ctx.runMutation(internal.integrationSecrets.refuseLinearRenewal, claim);
  }
  const finished = await ctx.runMutation(internal.integrationSecrets.finishLinearRenewal, { ...claim, ...envelope });
  if (finished.state === "rotated") return finished;
  // The grant may have expired during verification. Only its holder can refuse it.
  return ctx.runMutation(internal.integrationSecrets.refuseLinearRenewal, claim);
}

// Each invocation can commit one page and attempt at most one renewal.
export function defineAssignedIssuesPoll(read: ReadAssignedIssues, renew?: RenewAuthorization) {
  return internalAction({
    args: pageScope,
    handler: async (ctx, scope): Promise<PollResult> => {
      let renewedFrom: number | undefined;
      while (true) {
        const prepared = await ctx.runQuery(internal.linearSync.preparePoll, scope);
        if (prepared.state !== "ready") return { state: prepared.state, retryAt: prepared.retryAt };
        if (prepared.usageCheck) {
          const retryAt = await deferQueuedRead(ctx, prepared.usageCheck, scope.expectedCheckpointRevision);
          if (retryAt !== null) return { state: "deferred", retryAt };
        }
        const { binding, envelope, cursor } = prepared;
        if (renewedFrom === envelope.revision) return { state: "changed" };
        const tokens = await openProviderTokens(binding, envelope.revision, envelope);
        const expired = tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now();
        const response = expired ? { kind: "unauthorized" as const } :
          await readPage(read, binding.accountId, scope.teamId, cursor, tokens.accessToken);
        if (response.kind === "unauthorized" && renewedFrom === undefined && renew && tokens.refreshToken) {
          const result = await renewCredential(ctx, scope, renew, tokens.refreshToken, binding, envelope.revision, !expired);
          if (result.state === "busy") return { state: "deferred", retryAt: result.retryAt };
          if (result.state === "rate_limited") {
            return recordFailure(ctx, scope, { kind: "rate_limited", retryAfterMs: result.retryAfterMs }, envelope.revision);
          }
          if (result.state !== "reauthorize") {
            // Recheck both the cursor and consent and open the actual stored successor.
            renewedFrom = envelope.revision;
            continue;
          }
        }
        if (response.kind !== "page") return recordFailure(ctx, scope, response,
          response.kind === "unauthorized" ? envelope.revision : undefined);
        try {
          const { revision } = await ctx.runMutation(internal.linearSync.applyPage, { ...scope, ...response.page, requestCursor: cursor });
          return { state: "applied", revision, hasNextPage: response.page.cursor !== null };
        } catch (error) {
          if (error instanceof ConvexError && error.data === "LINEAR_VERSION_CONFLICT") {
            return recordFailure(ctx, scope, { kind: "transient" });
          }
          throw error;
        }
      }
    },
  });
}
