import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { storeProviderCredential } from "./integrationSecrets";
import { authorize, requireSessionUser } from "./model/access";
import { validGithubRepositories, validGrantedScopes } from "./model/connectionPolicy";
import { discoverGithubAccount, githubTokenPattern, verifyGithubToken, type GithubTokenCheck } from "./model/githubTokenHttp";
import { sealProviderTokens } from "./model/providerTokens";
import { normalizeOperationId } from "./model/operations";
import { checkPublicId } from "./model/taskDomain";
import { workspaceId } from "./model/values";

// A GitHub personal access token is the owner's alternative to registering and installing a GitHub App. The token
// is checked against the consented GitHub login and every selected repository, then sealed like the App's access
// token: same consent binding, encryption, readers and disconnect/purge. It is never renewed; when GitHub stops
// accepting it, the connection asks for a new one.
function unavailable(): never {
  throw new ConvexError({ code: "GITHUB_TOKEN_UNAVAILABLE" });
}

async function loadConnection(ctx: QueryCtx, args: { workspaceId: Id<"workspaces">; publicId: string }) {
  // Convex forwards the calling action's identity, so the owner is resolved here rather than passed in.
  const userId = requireSessionUser(await getAuthUserId(ctx));
  const { db } = ctx;
  await authorize(db, args.workspaceId, userId, "manage");
  const row = await db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", args.workspaceId).eq("publicId", args.publicId)).unique();
  if (!row || row.userId !== userId || row.provider !== "github" || !validGithubRepositories(row.scopeIds) ||
      (row.state !== "active" && row.state !== "reauthorization_required") ||
      !validGrantedScopes("github", row.requestedScopes, row.requestedScopes)) return unavailable();
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", row._id)).unique();
  if (row.secretRef !== secret?._id) return unavailable();
  return { row, secretRevision: secret?.revision ?? 0 };
}

const connectionArgs = { workspaceId, publicId: v.string(), expectedRevision: v.number() };

export const prepare = internalQuery({
  args: connectionArgs,
  handler: async (ctx, args) => {
    const { row, secretRevision } = await loadConnection(ctx, args);
    if (row.revision !== args.expectedRevision) throw new ConvexError({ code: "REVISION_CONFLICT" });
    const { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } = row;
    return { secretRevision, binding: { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } };
  },
});

export const finish = internalMutation({
  args: { ...connectionArgs, expectedSecretRevision: v.number(), iv: v.string(), sealed: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { row } = await loadConnection(ctx, args);
    await storeProviderCredential(ctx, { workspaceId: args.workspaceId, connectionId: row._id,
      expectedConnectionRevision: args.expectedRevision, expectedSecretRevision: args.expectedSecretRevision,
      provider: "github", accountId: row.accountId, grantedScopes: row.requestedScopes ?? [], iv: args.iv, sealed: args.sealed });
    return null;
  },
});

function requireViewer(check: GithubTokenCheck) {
  switch (check.kind) {
    case "viewer": return check;
    case "rejected": throw new ConvexError({ code: "GITHUB_TOKEN_REJECTED" });
    case "sso": throw new ConvexError({ code: "GITHUB_TOKEN_SSO" });
    case "repository": throw new ConvexError({ code: "GITHUB_TOKEN_REPOSITORY", repository: check.repository });
    case "permission": throw new ConvexError({ code: "GITHUB_TOKEN_PERMISSION", repository: check.repository,
      permission: check.permission });
    default: throw new ConvexError({ code: "GITHUB_TOKEN_UNVERIFIED" });
  }
}

export function defineGithubTokenConnect(send: typeof fetch) {
  return action({
    args: { workspaceId, publicId: v.string(), expectedRevision: v.number(), token: v.string() },
    returns: v.null(),
    handler: async (ctx, { workspaceId, publicId, expectedRevision, token }) => {
      if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("UNAUTHENTICATED");
      checkPublicId(publicId);
      const key = token.trim();
      if (!githubTokenPattern.test(key)) throw new ConvexError({ code: "GITHUB_TOKEN_INVALID" });
      const address = { workspaceId, publicId, expectedRevision };
      const { binding, secretRevision } = await ctx.runQuery(internal.githubToken.prepare, address);
      const check = await verifyGithubToken(send, key, binding.scopeIds, binding.requestedScopes?.includes("checks:read") === true);
      const viewer = requireViewer(check);
      // Bind the token to the GitHub login the owner consented to, as the App sign-in binds its installation.
      if (viewer.login.toLowerCase() !== binding.accountId.toLowerCase()) {
        throw new ConvexError({ code: "GITHUB_TOKEN_ACCOUNT_MISMATCH" });
      }
      const envelope = await sealProviderTokens(binding, secretRevision + 1,
        { accessToken: key, githubUser: { id: viewer.id, login: viewer.login } });
      await ctx.runMutation(internal.githubToken.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope });
      return null;
    },
  });
}

export const connect = defineGithubTokenConnect((...args) => fetch(...args));

/** The owner's live GitHub connection for one GitHub login, if any. Logins compare without case. */
export const locate = internalQuery({
  args: { workspaceId, login: v.string() },
  returns: v.union(v.null(), v.object({ publicId: v.string(), revision: v.number(), state: v.string() })),
  handler: async (ctx, { workspaceId, login }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    // Only live connections are read, so a long history of disconnected ones cannot hide the live one.
    for (const state of ["active", "reauthorization_required", "paused"] as const) {
      const rows = await ctx.db.query("integrationConnections").withIndex("by_workspace_user_provider_state", q =>
        q.eq("workspaceId", workspaceId).eq("userId", userId).eq("provider", "github").eq("state", state)).take(200);
      const row = rows.find(candidate => candidate.accountId.toLowerCase() === login.toLowerCase());
      if (row) return { publicId: row.publicId, revision: row.revision, state: row.state };
    }
    return null;
  },
});

/** Refuses a caller who cannot manage the workspace before any request leaves for the provider. */
export const gate = internalQuery({
  args: { workspaceId },
  returns: v.null(),
  handler: async (ctx, { workspaceId }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "manage");
    return null;
  },
});

type Located = { publicId: string; revision: number; state: string } | null;

function errorCode(error: unknown) {
  return error instanceof ConvexError && typeof error.data === "object" && error.data !== null ? (error.data as { code?: unknown }).code : undefined;
}

// Connecting by token alone: the token names the GitHub login and the repositories it can read, so the owner does not
// type them first. The consent this records is the one the form would: this login, these repositories, read only, with
// check status when the token allows it. A token for a login that is already connected replaces that credential.
export function defineGithubTokenSetup(send: typeof fetch) {
  return action({
    args: { workspaceId, operationId: v.string(), token: v.string() },
    returns: v.object({ publicId: v.string(), repositories: v.number(), moreRepositories: v.boolean(), checks: v.boolean(),
      created: v.boolean() }),
    handler: async (ctx, { workspaceId, operationId, token }): Promise<{ publicId: string; repositories: number; moreRepositories: boolean;
      checks: boolean; created: boolean }> => {
      if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("UNAUTHENTICATED");
      const key = token.trim();
      if (!githubTokenPattern.test(key)) throw new ConvexError({ code: "GITHUB_TOKEN_INVALID" });
      normalizeOperationId(operationId);
      await ctx.runQuery(internal.githubToken.gate, { workspaceId });
      const account = await discoverGithubAccount(send, key);
      if (account.kind === "rejected") throw new ConvexError({ code: "GITHUB_TOKEN_REJECTED" });
      if (account.kind === "sso") throw new ConvexError({ code: "GITHUB_TOKEN_SSO" });
      if (account.kind === "no_repositories") throw new ConvexError({ code: "GITHUB_TOKEN_NO_REPOSITORIES" });
      if (account.kind !== "account") throw new ConvexError({ code: "GITHUB_TOKEN_UNVERIFIED" });
      const where = { workspaceId, login: account.login };
      let existing: Located = await ctx.runQuery(internal.githubToken.locate, where);
      let created = false;
      if (!existing) {
        // Ask for check status when the token can read it in every repository. Only GitHub saying that it cannot
        // drops check status; any other failure of this request stops here, before a consent is recorded, so a
        // passing error cannot leave the connection without checks for good.
        const withChecks = await verifyGithubToken(send, key, account.repositories, true);
        const lacksChecks = withChecks.kind === "permission" && withChecks.permission === "checks";
        if (!lacksChecks) requireViewer(withChecks);
        const requestedScopes = lacksChecks ? ["pull_requests:read"] : ["pull_requests:read", "checks:read"];
        try {
          const saved = await ctx.runMutation(api.connections.consent, { workspaceId, operationId, provider: "github",
            accountId: account.login, scopeIds: account.repositories, requestedScopes, metadataPolicy: "minimal" });
          existing = { publicId: saved.targetPublicId, revision: saved.revision, state: "reauthorization_required" };
          created = true;
        } catch (error) {
          // Another tab consented in between; use that connection.
          if (errorCode(error) !== "CONNECTION_EXISTS") throw error;
          existing = await ctx.runQuery(internal.githubToken.locate, where);
        }
      }
      if (!existing) return unavailable();
      if (existing.state === "paused") throw new ConvexError({ code: "GITHUB_TOKEN_PAUSED" });
      const address = { workspaceId, publicId: existing.publicId, expectedRevision: existing.revision };
      const { binding, secretRevision } = await ctx.runQuery(internal.githubToken.prepare, address);
      const checks = binding.requestedScopes?.includes("checks:read") === true;
      // The saved selection is what the token must cover, whether it was just discovered or consented earlier.
      const viewer = requireViewer(await verifyGithubToken(send, key, binding.scopeIds, checks));
      if (viewer.login.toLowerCase() !== binding.accountId.toLowerCase()) throw new ConvexError({ code: "GITHUB_TOKEN_ACCOUNT_MISMATCH" });
      const envelope = await sealProviderTokens(binding, secretRevision + 1,
        { accessToken: key, githubUser: { id: viewer.id, login: viewer.login } });
      await ctx.runMutation(internal.githubToken.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope });
      // A retry that completes a connection whose first attempt stopped after its consent still made it.
      const fresh = created || secretRevision === 0;
      return { publicId: existing.publicId, repositories: binding.scopeIds.length, moreRepositories: fresh && account.moreRepositories,
        checks, created: fresh };
    },
  });
}

export const setup = defineGithubTokenSetup((...args) => fetch(...args));
