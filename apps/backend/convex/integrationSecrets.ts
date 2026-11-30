import { ConvexError, v, type Infer } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { authorize } from "./model/access";
import { consentPolicy, validGrantedScopes } from "./model/connectionPolicy";
import { stopLinearCadences } from "./model/linearRefresh";
import { stopGithubCadences } from "./model/githubCadence";
import { openProviderTokens } from "./model/providerTokens";
import { provider, workspaceId } from "./model/values";

const address = { workspaceId, connectionId: v.id("integrationConnections"), expectedConnectionRevision: v.number() };
type ConnectionAddress = { workspaceId: Id<"workspaces">; connectionId: Id<"integrationConnections"> };

async function load(db: QueryCtx["db"], args: ConnectionAddress) {
  const row = await db.get("integrationConnections", args.connectionId);
  if (!row || row.workspaceId !== args.workspaceId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  await authorize(db, row.workspaceId, row.userId, "manage");
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", row._id)).unique();
  if (row.secretRef !== secret?._id) throw new ConvexError("PROVIDER_SECRET_UNAVAILABLE");
  return { row, secret };
}

const storeArgs = v.object({ ...address, expectedSecretRevision: v.number(), provider, accountId: v.string(),
  grantedScopes: v.array(v.string()), iv: v.string(), sealed: v.string() });

export async function storeProviderCredential(ctx: MutationCtx, args: Infer<typeof storeArgs>) {
  const { db } = ctx;
  const { row, secret } = await load(db, args);
  if ((row.state !== "active" && row.state !== "reauthorization_required") ||
      args.provider !== row.provider || args.accountId !== row.accountId ||
      !validGrantedScopes(row.provider, row.requestedScopes, args.grantedScopes)) throw new ConvexError("INTEGRATION_UNAVAILABLE");
  const revision = args.expectedSecretRevision + 1;
  if (secret && row.state === "active" && row.revision === args.expectedConnectionRevision + 1 &&
      secret.revision === revision && secret.iv === args.iv && secret.sealed === args.sealed) {
    return { connectionRevision: row.revision, secretRevision: secret.revision };
  }
  if (row.revision !== args.expectedConnectionRevision || (secret?.revision ?? 0) !== args.expectedSecretRevision) {
    throw new ConvexError("INTEGRATION_REVISION_CONFLICT");
  }
  await openProviderTokens(row, revision, args);
  if (secret && row.provider === "linear") await stopLinearCadences(ctx, row);
  if (secret && row.provider === "github") await stopGithubCadences(ctx, row);
  const envelope = { iv: args.iv, sealed: args.sealed, revision };
  const secretRef = secret?._id ?? await db.insert("integrationSecrets", { ...envelope, connectionId: row._id });
  if (secret) await db.patch(secret._id, { ...envelope, linearRenewal: undefined, githubRenewal: undefined });
  const connectionRevision = row.revision + 1;
  await db.patch(row._id, { secretRef, grantedScopes: [...args.grantedScopes].sort(), state: "active",
    ...(row.provider === "outlook" && { outlookAuthorizationRevision: connectionRevision }),
    revision: connectionRevision, updatedAt: Date.now() });
  return { connectionRevision, secretRevision: revision };
}

export const store = internalMutation({
  args: storeArgs,
  returns: v.object({ connectionRevision: v.number(), secretRevision: v.number() }),
  handler: storeProviderCredential,
});

export const readSealed = internalQuery({
  args: address,
  returns: v.object({ sealed: v.string(), iv: v.string(), revision: v.number() }),
  handler: async ({ db }, args) => {
    const { row, secret } = await load(db, args);
    if (!secret || row.state !== "active" || row.revision !== args.expectedConnectionRevision ||
        !validGrantedScopes(row.provider, row.requestedScopes, row.grantedScopes)) throw new ConvexError("INTEGRATION_UNAVAILABLE");
    return { sealed: secret.sealed, iv: secret.iv, revision: secret.revision };
  },
});

const renewalAddress = v.object({ ...address, expectedSecretRevision: v.number(), claimId: v.string() });
const changed = { state: "changed" } as const;
const reauthorize = { state: "reauthorize" } as const;

function linearClaimDeadline(secret: Doc<"integrationSecrets">, claimId: string) {
  const claim = secret.linearRenewal;
  return claim && claim !== "reauthorize" && !claim.rateLimited && claim.claimId === claimId ? claim.retryAt : 0;
}

async function currentLinearCredential(db: QueryCtx["db"], args: Infer<typeof renewalAddress>) {
  try {
    const { row, secret } = await load(db, args);
    if (!secret || row.provider !== "linear" || row.state !== "active" || row.revision !== args.expectedConnectionRevision ||
        secret.revision !== args.expectedSecretRevision || !row.requestedScopes ||
        !validGrantedScopes("linear", row.requestedScopes, row.grantedScopes)) return null;
    consentPolicy("linear", row.accountId, row.scopeIds, row.requestedScopes, row.metadataPolicy);
    // Opening the current envelope checks its account, selected teams, scopes and owner against today's consent.
    const tokens = await openProviderTokens(row, secret.revision, secret);
    return { row, secret, tokens };
  } catch (error) {
    if (error instanceof ConvexError) return null;
    throw error;
  }
}

export const claimLinearRenewal = internalMutation({
  args: { ...renewalAddress.fields, rejected: v.optional(v.literal(true)) },
  returns: v.union(v.object({ state: v.literal("claimed") }), v.object({ state: v.literal("busy"), retryAt: v.number() }),
    v.object({ state: v.literal("changed") }), v.object({ state: v.literal("reauthorize") })),
  handler: async ({ db }, args) => {
    const current = await currentLinearCredential(db, args);
    if (!current) return changed;
    const { secret, tokens } = current;
    const now = Date.now();
    const pending = secret.linearRenewal;
    if (pending === "reauthorize") return reauthorize;
    if (pending) {
      if (pending.retryAt > now) return { state: "busy" as const, retryAt: pending.retryAt };
      if (!pending.rateLimited) {
        // A lost response might already have consumed the only refresh token. Never grant a second exchange.
        await db.patch(secret._id, { linearRenewal: "reauthorize" });
        return reauthorize;
      }
      if (pending.claimId === args.claimId) return changed;
    }
    if (!args.rejected && (tokens.expiresAt === undefined || tokens.expiresAt > now)) return changed;
    if (!tokens.refreshToken) return reauthorize;
    await db.patch(secret._id, { linearRenewal: { claimId: args.claimId, retryAt: now + 60_000 } });
    return { state: "claimed" as const };
  },
});

export const finishLinearRenewal = internalMutation({
  args: { ...renewalAddress.fields, iv: v.string(), sealed: v.string() },
  returns: v.union(v.object({ state: v.literal("changed") }), v.object({ state: v.literal("rotated") })),
  handler: async ({ db }, args) => {
    const current = await currentLinearCredential(db, args);
    if (!current || linearClaimDeadline(current.secret, args.claimId) <= Date.now()) return changed;
    const revision = current.secret.revision + 1;
    try {
      const next = await openProviderTokens(current.row, revision, args);
      if (!next.expiresAt || next.expiresAt <= Date.now() || !next.refreshToken || next.refreshToken === current.tokens.refreshToken) return changed;
    } catch (error) {
      if (error instanceof ConvexError) return changed;
      throw error;
    }
    await db.patch(current.secret._id, { revision, iv: args.iv, sealed: args.sealed, linearRenewal: undefined });
    return { state: "rotated" as const };
  },
});

export const refuseLinearRenewal = internalMutation({
  args: renewalAddress,
  returns: v.union(v.object({ state: v.literal("changed") }), v.object({ state: v.literal("reauthorize") })),
  handler: async ({ db }, args) => {
    const current = await currentLinearCredential(db, args);
    if (!current || !linearClaimDeadline(current.secret, args.claimId)) return changed;
    await db.patch(current.secret._id, { linearRenewal: "reauthorize" });
    return reauthorize;
  },
});

// Only a confirmed token-endpoint 429 proves this exchange did not issue successor credentials.
export const deferLinearRenewal = internalMutation({
  args: { ...renewalAddress.fields, retryAfterMs: v.optional(v.number()) },
  returns: v.union(v.object({ state: v.literal("changed") }), v.object({ state: v.literal("deferred"), retryAt: v.number() })),
  handler: async ({ db }, args) => {
    const current = await currentLinearCredential(db, args);
    if (!current || linearClaimDeadline(current.secret, args.claimId) <= Date.now()) return changed;
    const delay = args.retryAfterMs ?? 0;
    if (!Number.isSafeInteger(delay) || delay < 0) throw new ConvexError("INVALID_RETRY_DELAY");
    const retryAt = Math.min(8_640_000_000_000_000, Date.now() + Math.max(30_000, delay));
    await db.patch(current.secret._id, { linearRenewal: { claimId: args.claimId, retryAt, rateLimited: true } });
    return { state: "deferred" as const, retryAt };
  },
});
