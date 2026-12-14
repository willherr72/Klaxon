import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { api, internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { storeProviderCredential } from "./integrationSecrets";
import { authorize, requireSessionUser } from "./model/access";
import { validGrantedScopes } from "./model/connectionPolicy";
import { discoverLinearAccount, linearApiKeyPattern, verifyLinearApiKey } from "./model/linearApiKeyHttp";
import { sealProviderTokens } from "./model/providerTokens";
import { normalizeOperationId } from "./model/operations";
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

// Status sync asks Linear for write access on top of read. The key is sealed for the scopes it is stored under.
function scopesFor(current: string[] | undefined, statusSync: boolean | undefined) {
  return statusSync ? ["read", "write"] : [...(current ?? [])].sort();
}

// Names are kept for consented teams only. A team this key no longer lists keeps the name it had; a renamed one
// takes the new name. Returns nothing when there is nothing to change, so a key check never rewrites the row idly.
function mergedTeamNames(scopeIds: string[], current: Record<string, string> | undefined, learned: Record<string, string> | undefined) {
  if (!learned) return undefined;
  const names: Record<string, string> = {};
  for (const teamId of scopeIds.slice(0, 64)) {
    const name = [...(learned[teamId] ?? current?.[teamId] ?? "").trim()].slice(0, 120).join("").trim();
    if (name && /^[A-Za-z0-9.:@/+~=-][A-Za-z0-9._:@/+~=-]{0,511}$/u.test(teamId)) names[teamId] = name;
  }
  const before = current ?? {};
  const same = Object.keys(names).length === Object.keys(before).length && Object.keys(names).every(id => names[id] === before[id]);
  return same ? undefined : names;
}

export const finish = internalMutation({
  args: { ...connectionArgs, expectedSecretRevision: v.number(), iv: v.string(), sealed: v.string(),
    statusSync: v.optional(v.boolean()), teamNames: v.optional(v.record(v.string(), v.string())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { row } = await loadConnection(ctx, args);
    const requestedScopes = scopesFor(row.requestedScopes, args.statusSync);
    if (requestedScopes.join(" ") !== [...(row.requestedScopes ?? [])].sort().join(" ")) {
      // Same transaction as the credential: the new consent and the key sealed for it land together or not at all.
      if (row.revision !== args.expectedRevision) throw new ConvexError({ code: "REVISION_CONFLICT" });
      await ctx.db.patch("integrationConnections", row._id, { requestedScopes });
    }
    await storeProviderCredential(ctx, { workspaceId: args.workspaceId, connectionId: row._id,
      expectedConnectionRevision: args.expectedRevision, expectedSecretRevision: args.expectedSecretRevision,
      provider: "linear", accountId: row.accountId, grantedScopes: requestedScopes, iv: args.iv, sealed: args.sealed });
    if (args.statusSync) await ctx.db.patch("integrationConnections", row._id, { linearStatusSync: true });
    const linearTeamNames = mergedTeamNames(row.scopeIds, row.linearTeamNames, args.teamNames);
    if (linearTeamNames) await ctx.db.patch("integrationConnections", row._id, { linearTeamNames });
    return null;
  },
});

export function defineLinearApiKeyConnect(send: typeof fetch) {
  return action({
    args: { workspaceId, publicId: v.string(), expectedRevision: v.number(), apiKey: v.string(), statusSync: v.optional(v.boolean()) },
    returns: v.null(),
    handler: async (ctx, { workspaceId, publicId, expectedRevision, apiKey, statusSync }) => {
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
      const envelope = await sealProviderTokens({ ...binding, requestedScopes: scopesFor(binding.requestedScopes, statusSync) },
        secretRevision + 1, { accessToken: key });
      await ctx.runMutation(internal.linearApiKey.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope,
        ...(statusSync && { statusSync }), teamNames: viewer.teamNames });
      return null;
    },
  });
}

export const connect = defineLinearApiKeyConnect((...args) => fetch(...args));

/** The owner's live Linear connection for one Linear account, if any. A paused one counts: it is resumed, not doubled. */
export const locate = internalQuery({
  args: { workspaceId, accountId: v.string() },
  returns: v.union(v.null(), v.object({ publicId: v.string(), revision: v.number(), state: v.string() })),
  handler: async (ctx, { workspaceId, accountId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    for (const state of ["active", "reauthorization_required", "paused"] as const) {
      const row = await ctx.db.query("integrationConnections").withIndex("by_workspace_user_provider_account_state", q =>
        q.eq("workspaceId", workspaceId).eq("userId", userId).eq("provider", "linear").eq("accountId", accountId).eq("state", state)).first();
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

// Connecting by key alone: the key names the Linear account and the teams its owner belongs to, so the owner does
// not look up IDs first. The consent this records is the one the form would: this account, these teams, read only.
// A key for an account that is already connected replaces that connection's credential.
export function defineLinearApiKeySetup(send: typeof fetch) {
  return action({
    args: { workspaceId, operationId: v.string(), apiKey: v.string(), statusSync: v.optional(v.boolean()) },
    returns: v.object({ publicId: v.string(), teams: v.number(), moreTeams: v.boolean(), created: v.boolean() }),
    handler: async (ctx, { workspaceId, operationId, apiKey, statusSync }): Promise<{ publicId: string; teams: number; moreTeams: boolean; created: boolean }> => {
      if (!(await ctx.auth.getUserIdentity())) throw new ConvexError("UNAUTHENTICATED");
      const key = apiKey.trim();
      if (!linearApiKeyPattern.test(key)) throw new ConvexError({ code: "LINEAR_API_KEY_INVALID" });
      normalizeOperationId(operationId);
      await ctx.runQuery(internal.linearApiKey.gate, { workspaceId });
      const account = await discoverLinearAccount(send, key);
      if (account.kind === "rejected") throw new ConvexError({ code: "LINEAR_API_KEY_REJECTED" });
      if (account.kind === "no_teams") throw new ConvexError({ code: "LINEAR_API_KEY_NO_TEAMS" });
      if (account.kind !== "account") throw new ConvexError({ code: "LINEAR_API_KEY_UNVERIFIED" });
      const where = { workspaceId, accountId: account.id };
      let existing: Located = await ctx.runQuery(internal.linearApiKey.locate, where);
      let created = false;
      if (!existing) {
        try {
          const saved = await ctx.runMutation(api.connections.consent, { workspaceId, operationId, provider: "linear",
            accountId: account.id, scopeIds: account.teamIds, requestedScopes: ["read"], metadataPolicy: "minimal" });
          existing = { publicId: saved.targetPublicId, revision: saved.revision, state: "reauthorization_required" };
          created = true;
        } catch (error) {
          // Another tab consented in between; use that connection.
          if (errorCode(error) !== "CONNECTION_EXISTS") throw error;
          existing = await ctx.runQuery(internal.linearApiKey.locate, where);
        }
      }
      if (!existing) return unavailable();
      if (existing.state === "paused") throw new ConvexError({ code: "LINEAR_API_KEY_PAUSED" });
      const address = { workspaceId, publicId: existing.publicId, expectedRevision: existing.revision };
      const { binding, secretRevision } = await ctx.runQuery(internal.linearApiKey.prepare, address);
      // The key is sealed only for the account Linear reported for it, as the older connect action checks.
      if (binding.accountId !== account.id) return unavailable();
      const envelope = await sealProviderTokens({ ...binding, requestedScopes: scopesFor(binding.requestedScopes, statusSync) },
        secretRevision + 1, { accessToken: key });
      await ctx.runMutation(internal.linearApiKey.finish, { ...address, expectedSecretRevision: secretRevision, ...envelope,
        ...(statusSync && { statusSync }), teamNames: account.teamNames });
      // A retry that completes a connection whose first attempt stopped after its consent still made it.
      const fresh = created || secretRevision === 0;
      return { publicId: existing.publicId, teams: binding.scopeIds.length, moreTeams: fresh && account.moreTeams, created: fresh };
    },
  });
}

export const setup = defineLinearApiKeySetup((...args) => fetch(...args));
