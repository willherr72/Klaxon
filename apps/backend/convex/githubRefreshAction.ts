"use node";

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { job } from "./model/githubRefresh";
import { githubOAuthConfig, githubRenewalFailure, renewGithubInstallation } from "./model/githubOAuth";
import { makeGithubPrReader } from "./model/githubPrHttp";
import type { GithubPrReadResult } from "./model/githubRefreshReader";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "./model/providerTokens";

const read = makeGithubPrReader();

export const run = internalAction({
  args: job.fields,
  handler: async (ctx, args): Promise<void> => {
    const prepared = await ctx.runMutation(internal.githubRefresh.start, args);
    if (!prepared) return;
    const {binding, envelope, repository, number} = prepared;
    let {grant} = prepared;
    let claimId: string | undefined;
    let response: GithubPrReadResult;
    const readCurrent = async (token: ProviderTokens): Promise<GithubPrReadResult | {kind: "expired"} | undefined> => {
      if (!await ctx.runMutation(internal.githubRefresh.stillAuthorized, {...args, grant})) return;
      const expired = () => token.expiresAt !== undefined && token.expiresAt <= Date.now();
      if (expired()) return {kind: "expired"};
      const result = await read({repository, number, includeChecks: grant.includeChecks}, token.accessToken);
      return result.kind === "unauthorized" && expired() ? {kind: "expired"} : result;
    };
    try {
      let token = await openProviderTokens(binding, envelope.revision, envelope);
      let result = await readCurrent(token);
      if (!result) return;
      if (result.kind === "expired" && token.githubInstallation) {
        const lease = await ctx.runMutation(internal.githubRefresh.claimRenewal, {...args, grant});
        if (!lease) return;
        claimId = lease;
        let withdrawn = false;
        const authorizedFetch: typeof fetch = async (input, init) => {
          if (!await ctx.runMutation(internal.githubRefresh.stillAuthorized, {...args, grant, claimId})) {
            withdrawn = true;
            throw Error("Refresh is no longer authorized");
          }
          return fetch(input, init);
        };
        try {
          token = await renewGithubInstallation(authorizedFetch, githubOAuthConfig(), binding, token.githubInstallation);
        } catch (error) {
          if (withdrawn) return;
          const outcome = githubRenewalFailure(error);
          await ctx.runMutation(internal.githubRefresh.finish, {...args, grant, claimId, outcome});
          return;
        }
        const secretRevision = envelope.revision + 1;
        const successor = await sealProviderTokens(binding, secretRevision, token);
        if (!await ctx.runMutation(internal.githubRefresh.commitRenewal, {...args, grant, claimId, ...successor})) return;
        claimId = undefined;
        grant = {...grant, secretRevision};
        result = await readCurrent(token);
        if (!result) return;
        // A second expiry exhausts this job's single renewal. Keep the grant and back off.
        response = result.kind === "expired" ? {kind: "transient"} : result;
      } else {
        response = result.kind === "expired" ? {kind: "unauthorized"} : result;
      }
    } catch {
      response = {kind: "transient"};
    }
    const finish = internal.githubRefresh.finish;
    if (response.kind === "success") {
      try {
        await ctx.runMutation(finish, {...args, grant, outcome: response});
        return;
      } catch {
        // Reject malformed, conflicting or partial evidence without dropping existing fields.
        response = {kind: "unavailable"};
      }
    }
    const outcome = response.kind === "rate_limited" ? {kind: response.kind, retryAfterMs: response.retryAfterMs}
      : {kind: response.kind};
    await ctx.runMutation(finish, {...args, grant, claimId, outcome});
  },
});
