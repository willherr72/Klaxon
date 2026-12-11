"use node";

import { makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { internalAction } from "./_generated/server";
import type { grant as grantValidator } from "./githubRefresh";
import { githubOAuthConfig, githubRenewalFailure, renewGithubInstallation } from "./model/githubOAuth";
import { makeGithubPrBatchReader } from "./model/githubPrHttp";
import type { GithubPrBatchReadResult } from "./model/githubRefreshReader";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "./model/providerTokens";

type Grant = Infer<typeof grantValidator>;
type Job = { checkpointId: string; operationId: string };
type Envelope = { iv: string; sealed: string; revision: number };
type Started = { repository: string; numbers: number[]; grant: Grant; binding: Parameters<typeof openProviderTokens>[0]; envelope: Envelope };
type Outcome = { kind: "success"; observations: unknown[]; missing: number[] } | { kind: "unavailable" | "transient" | "unauthorized" }
  | { kind: "rate_limited"; retryAfterMs?: number };

// Module references: _generated/api.d.ts predates this module.
const start = makeFunctionReference<"mutation", Job, Started | null>("githubPrBatch:start");
const stillAuthorized = makeFunctionReference<"mutation", Job & { grant: Grant; claimId?: string }, boolean>("githubPrBatch:stillAuthorized");
const claimRenewal = makeFunctionReference<"mutation", Job & { grant: Grant }, string | null>("githubPrBatch:claimRenewal");
const commitRenewal = makeFunctionReference<"mutation", Job & { grant: Grant; claimId: string; iv: string; sealed: string }, boolean>(
  "githubPrBatch:commitRenewal");
const finish = makeFunctionReference<"mutation", Job & { grant: Grant; claimId?: string; outcome: Outcome }, null>("githubPrBatch:finish");
const abandon = makeFunctionReference<"mutation", Job, null>("githubPrBatch:abandon");

const read = makeGithubPrBatchReader();

/** One batched read of a repository's tracked pull requests, queued when the owner opens Pull requests. */
export const run = internalAction({
  args: { checkpointId: v.id("syncCheckpoints"), operationId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const prepared = await ctx.runMutation(start, args);
    if (!prepared) return;
    const { binding, envelope, repository, numbers } = prepared;
    let { grant } = prepared;
    let claimId: string | undefined;
    let response: GithubPrBatchReadResult;
    const readCurrent = async (token: ProviderTokens): Promise<GithubPrBatchReadResult | { kind: "expired" } | undefined> => {
      if (!await ctx.runMutation(stillAuthorized, { ...args, grant })) return;
      const expired = () => token.expiresAt !== undefined && token.expiresAt <= Date.now();
      if (expired()) return { kind: "expired" };
      const result = await read({ repository, numbers, includeChecks: grant.includeChecks }, token.accessToken);
      return result.kind === "unauthorized" && expired() ? { kind: "expired" } : result;
    };
    try {
      let token = await openProviderTokens(binding, envelope.revision, envelope);
      let result = await readCurrent(token);
      if (!result) return void await ctx.runMutation(abandon, args);
      if (result.kind === "expired" && token.githubInstallation) {
        const lease = await ctx.runMutation(claimRenewal, { ...args, grant });
        if (!lease) return void await ctx.runMutation(abandon, args);
        claimId = lease;
        let withdrawn = false;
        const authorizedFetch: typeof fetch = async (input, init) => {
          if (!await ctx.runMutation(stillAuthorized, { ...args, grant, claimId })) {
            withdrawn = true;
            throw Error("Refresh is no longer authorized");
          }
          return fetch(input, init);
        };
        try {
          token = await renewGithubInstallation(authorizedFetch, githubOAuthConfig(), binding, token.githubInstallation);
        } catch (error) {
          if (withdrawn) return void await ctx.runMutation(abandon, args);
          await ctx.runMutation(finish, { ...args, grant, claimId, outcome: githubRenewalFailure(error) });
          return;
        }
        const secretRevision = envelope.revision + 1;
        const successor = await sealProviderTokens(binding, secretRevision, token);
        if (!await ctx.runMutation(commitRenewal, { ...args, grant, claimId, ...successor })) {
          return void await ctx.runMutation(abandon, args);
        }
        claimId = undefined;
        grant = { ...grant, secretRevision };
        result = await readCurrent(token);
        if (!result) return void await ctx.runMutation(abandon, args);
        response = result.kind === "expired" ? { kind: "transient" } : result;
      } else {
        response = result.kind === "expired" ? { kind: "unauthorized" } : result;
      }
    } catch {
      response = { kind: "transient" };
    }
    if (response.kind === "success") {
      try {
        await ctx.runMutation(finish, { ...args, grant, outcome: response });
        return;
      } catch {
        // Reject malformed or conflicting evidence without touching any link.
        response = { kind: "unavailable" };
      }
    }
    const outcome: Outcome = response.kind === "rate_limited" ? { kind: "rate_limited", retryAfterMs: response.retryAfterMs }
      : { kind: response.kind };
    await ctx.runMutation(finish, { ...args, grant, claimId, outcome });
  },
});
