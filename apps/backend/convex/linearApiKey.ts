import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { storeProviderCredential } from "./integrationSecrets";
import { authorize, requireSessionUser } from "./model/access";
import { validGrantedScopes } from "./model/connectionPolicy";
import { linearApiKeyPattern, verifyLinearApiKey } from "./model/linearApiKeyHttp";
import { sealProviderTokens } from "./model/providerTokens";
import { checkPublicId } from "./model/taskDomain";
import { workspaceId } from "./model/values";

// A Linear personal API key is the owner's alternative to the OAuth handoff when they cannot register an OAuth
// application (Linear restricts that to workspace admins). The key is checked against the consented Linear account,
// then sealed exactly like an OAuth access token: same consent binding, encryption, readers and disconnect/purge.
function unavailable(): never {
  throw new ConvexError({ code: "LINEAR_API_KEY_UNAVAILABLE" });
}

async function loadConnection(ctx: QueryCtx, args: { workspaceId: Id<"workspaces">; publicId: string }) {
  // Convex forwards the calling action's identity, so the owner is resolved here rather than passed in.
  const userId = requireSessionUser(await getAuthUserId(ctx));
  const { db } = ctx;
  await authorize(db, args.workspaceId, userId, "manage");
  const row = await db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", args.workspaceId).eq("publicId", args.publicId)).unique();
  if (!row || row.userId !== userId || row.provider !== "linear" || !row.scopeIds.length ||
      (row.state !== "active" && row.state !== "reauthorization_required") ||
      !validGrantedScopes("linear", row.requestedScopes, row.requestedScopes)) return unavailable();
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
      provider: "linear", accountId: row.accountId, grantedScopes: row.requestedScopes ?? [], iv: args.iv, sealed: args.sealed });
    return null;
  },
});

export function defineLinearApiKeyConnect(send: typeof fetch) {
  return action({
    args: { workspaceId, publicId: v.string(), expectedRevision: v.number(), apiKey: v.string() },
    returns: v.null(),
    handler: async (ctx, { workspaceId, publicId, expectedRevision, apiKey }) => {
      if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("UNAUTHENTICATED");
      checkPublicId(publicId);
      const key = apiKey.trim();
      if (!linearApiKeyPattern.test(key)) throw new ConvexError({ code: "LINEAR_API_KEY_INVALID" });
      const address = { workspaceId, publicId, expectedRevision };
      const { binding, secretRevision } = await ctx.runQuery(internal.linearApiKey.prepare, address);
      const viewer = await verifyLinearApiKey(send, key);
      if (viewer.kind === "rejected") throw new ConvexError({ code: "LINEAR_API_KEY_REJECTED" });
      if (viewer.kind !== "viewer") throw new ConvexError({ code: "LINEAR_API_KEY_UNVERIFIED" });
      // Bind the key to the account the owner consented to import, as the OAuth callback does.
      if (viewer.id !== binding.accountId) throw new ConvexError({ code: "LINEAR_API_KEY_ACCOUNT_MISMATCH" });
      const envelope = await sealProviderTokens(binding, secretRevision + 1, { accessToken: key });
      await ctx.runMutation(internal.linearApiKey.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope });
      return null;
    },
  });
}

export const connect = defineLinearApiKeyConnect((...args) => fetch(...args));
