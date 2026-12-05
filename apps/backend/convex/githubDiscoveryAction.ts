"use node";

import { makeFunctionReference } from "convex/server";
import type { Infer } from "convex/values";
import { internalAction } from "./_generated/server";
import { v } from "convex/values";
import type { grant } from "./githubRefresh";
import { githubOAuthConfig, githubRenewalFailure, renewGithubInstallation } from "./model/githubOAuth";
import { makeGithubDiscoveryReader, type GithubDiscoveryReadResult } from "./model/githubDiscoveryHttp";
import type { DiscoveryJob } from "./model/githubDiscovery";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "./model/providerTokens";

type Grant = Infer<typeof grant>;
type Prepared = { repository: string; grant: Grant;
  binding: Parameters<typeof openProviderTokens>[0]; envelope: { iv: string; sealed: string; revision: number } };
type Outcome = GithubDiscoveryReadResult;
const api = {
  start: makeFunctionReference<"mutation", DiscoveryJob, Prepared | null>("githubDiscovery:start"),
  stillAuthorized: makeFunctionReference<"mutation", DiscoveryJob & { grant: Grant; claimId?: string }, boolean>("githubDiscovery:stillAuthorized"),
  claimRenewal: makeFunctionReference<"mutation", DiscoveryJob & { grant: Grant }, string | null>("githubDiscovery:claimRenewal"),
  commitRenewal: makeFunctionReference<"mutation", DiscoveryJob & { grant: Grant; claimId: string; iv: string; sealed: string },
    boolean>("githubDiscovery:commitRenewal"),
  finish: makeFunctionReference<"mutation", DiscoveryJob & { grant: Grant; claimId?: string; outcome: Outcome },
    { created: number } | null>("githubDiscovery:finish"),
};

const read = makeGithubDiscoveryReader();

export const run = internalAction({
  args: { checkpointId: v.id("syncCheckpoints"), operationId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const prepared = await ctx.runMutation(api.start, args);
    if (!prepared) return;
    const { binding, envelope, repository } = prepared;
    let { grant } = prepared;
    let claimId: string | undefined;
    let response: Outcome;
    const readCurrent = async (token: ProviderTokens): Promise<Outcome | { kind: "expired" } | undefined> => {
      if (!await ctx.runMutation(api.stillAuthorized, { ...args, grant })) return;
      const expired = () => token.expiresAt !== undefined && token.expiresAt <= Date.now();
      if (expired()) return { kind: "expired" };
      // The login sealed with the grant names the author to search for; relevance is still checked by user ID.
      const login = token.githubInstallation?.login ?? token.githubUser?.login;
      if (!login) return { kind: "unavailable" };
      const result = await read(repository, token.accessToken, login);
      return result.kind === "unauthorized" && expired() ? { kind: "expired" } : result;
    };
    try {
      let token = await openProviderTokens(binding, envelope.revision, envelope);
      let result = await readCurrent(token);
      if (!result) return;
      if (result.kind === "expired" && token.githubInstallation) {
        const lease = await ctx.runMutation(api.claimRenewal, { ...args, grant });
        if (!lease) return;
        claimId = lease;
        let withdrawn = false;
        const authorizedFetch: typeof fetch = async (input, init) => {
          if (!await ctx.runMutation(api.stillAuthorized, { ...args, grant, claimId })) {
            withdrawn = true;
            throw Error("Discovery is no longer authorized");
          }
          return fetch(input, init);
        };
        try {
          token = await renewGithubInstallation(authorizedFetch, githubOAuthConfig(), binding, token.githubInstallation);
        } catch (error) {
          if (withdrawn) return;
          await ctx.runMutation(api.finish, { ...args, grant, claimId, outcome: githubRenewalFailure(error) as Outcome });
          return;
        }
        const secretRevision = envelope.revision + 1;
        const successor = await sealProviderTokens(binding, secretRevision, token);
        if (!await ctx.runMutation(api.commitRenewal, { ...args, grant, claimId, ...successor })) return;
        claimId = undefined;
        grant = { ...grant, secretRevision };
        result = await readCurrent(token);
        if (!result) return;
        response = result.kind === "expired" ? { kind: "transient" } : result;
      } else {
        response = result.kind === "expired" ? { kind: "unauthorized" } : result;
      }
    } catch {
      response = { kind: "transient" };
    }
    if (response.kind === "success") {
      try {
        await ctx.runMutation(api.finish, { ...args, grant, outcome: response });
        return;
      } catch {
        // A page that fails validation is rejected whole; nothing from it was written.
        response = { kind: "malformed" };
      }
    }
    await ctx.runMutation(api.finish, { ...args, grant, claimId, outcome: response });
  },
});
