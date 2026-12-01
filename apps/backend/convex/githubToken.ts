import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { storeProviderCredential } from "./integrationSecrets";
import { authorize, requireSessionUser } from "./model/access";
import { validGithubRepositories, validGrantedScopes } from "./model/connectionPolicy";
import { githubTokenPattern, verifyGithubToken } from "./model/githubTokenHttp";
import { sealProviderTokens } from "./model/providerTokens";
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
      switch (check.kind) {
        case "viewer": break;
        case "rejected": throw new ConvexError({ code: "GITHUB_TOKEN_REJECTED" });
        case "sso": throw new ConvexError({ code: "GITHUB_TOKEN_SSO" });
        case "repository": throw new ConvexError({ code: "GITHUB_TOKEN_REPOSITORY", repository: check.repository });
        case "permission": throw new ConvexError({ code: "GITHUB_TOKEN_PERMISSION", repository: check.repository,
          permission: check.permission });
        default: throw new ConvexError({ code: "GITHUB_TOKEN_UNVERIFIED" });
      }
      // Bind the token to the GitHub login the owner consented to, as the App sign-in binds its installation.
      if (check.login.toLowerCase() !== binding.accountId.toLowerCase()) {
        throw new ConvexError({ code: "GITHUB_TOKEN_ACCOUNT_MISMATCH" });
      }
      const envelope = await sealProviderTokens(binding, secretRevision + 1,
        { accessToken: key, githubUser: { id: check.id, login: check.login } });
      await ctx.runMutation(internal.githubToken.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope });
      return null;
    },
  });
}

export const connect = defineGithubTokenConnect((...args) => fetch(...args));
