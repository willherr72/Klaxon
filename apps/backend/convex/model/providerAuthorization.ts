import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, mutation, type MutationCtx } from "../_generated/server";
import { storeProviderCredential } from "../integrationSecrets";
import { authorize, requireSessionUser } from "./access";
import { consentPolicy, validGithubInstallationId, validGrantedScopes } from "./connectionPolicy";
import { authorizationChallenge, authorizationProviders, authorizationState, type OAuthProvider } from "./providerAuthorizationProof";
import { requireExpectedRevision, runOperation, sha256 } from "./operations";
import { checkPublicId } from "./taskDomain";

const lifetimeMs = 10 * 60_000;
const utf8 = new TextEncoder();
type Config = { clientId: string; redirectUri: string; tenantId?: string; appId?: string };
type Attempt = Doc<(typeof authorizationProviders)[OAuthProvider]["table"]>;

function configMatches(attempt: Attempt, config: Config) {
  return attempt.clientId === config.clientId && attempt.redirectUri === config.redirectUri &&
    ("tenantId" in attempt ? attempt.tenantId : undefined) === config.tenantId &&
    ("appId" in attempt ? attempt.appId : undefined) === config.appId;
}

async function githubConsentHash(connection: Doc<"integrationConnections">) {
  if (!validGithubInstallationId(connection.accountId)) throw new ConvexError({ code: "GITHUB_CONSENT_REQUIRED" });
  const consent = consentPolicy("github", connection.accountId, connection.scopeIds, connection.requestedScopes ?? [], connection.metadataPolicy);
  return sha256(utf8.encode(JSON.stringify(consent)));
}

export function defineProviderAuthorization<C extends Config>(provider: OAuthProvider, readConfig: () => C,
  authorizationUrl: (config: C, state: string, challenge: string, nonceSeed: string) => string | Promise<string>) {
  const { table, title } = authorizationProviders[provider];
  const action = "connection.start" + title + "Authorization";
  const code = provider.toUpperCase() + "_AUTHORIZATION_UNAVAILABLE";
  const unavailable = (): never => { throw new ConvexError({ code }); };

  async function currentSecretRevision(ctx: MutationCtx, connection: Doc<"integrationConnections">) {
    if (connection.provider !== provider || !connection.scopeIds.length ||
        (connection.state !== "active" && connection.state !== "reauthorization_required") ||
        !validGrantedScopes(provider, connection.requestedScopes, connection.requestedScopes)) return unavailable();
    const secret = await ctx.db.query("integrationSecrets").withIndex("by_connection", q =>
      q.eq("connectionId", connection._id)).unique();
    if (connection.secretRef !== secret?._id) return unavailable();
    return secret?.revision ?? 0;
  }

  const start = mutation({
    args: { workspaceId: v.id("workspaces"), publicId: v.string(), expectedRevision: v.number(), operationId: v.string() },
    returns: v.object({ authorizationUrl: v.string() }),
    handler: async (ctx, { workspaceId, publicId, expectedRevision, operationId }) => {
      const userId = requireSessionUser(await getAuthUserId(ctx));
      const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
      checkPublicId(publicId);
      const connection = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
        q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
      if (!connection || connection.userId !== userId) return unavailable();
      requireExpectedRevision(expectedRevision, connection.revision);
      const secretRevision = await currentSecretRevision(ctx, connection);
      const consentHash = provider === "github" ? await githubConsentHash(connection) : undefined;
      const config = readConfig();
      if (provider === "outlook" && connection.outlookTenantId !== config.tenantId) {
        // Only a never-credentialed consent may establish its tenant on its first explicit sign-in.
        if (connection.outlookTenantId !== undefined || connection.revision !== 1 || secretRevision !== 0 ||
            connection.state !== "reauthorization_required" || connection.grantedScopes !== undefined) {
          throw new ConvexError({ code: "OUTLOOK_CONSENT_REQUIRED" });
        }
      }
      const pending = () => ctx.db.query(table).withIndex("by_connection", q =>
        q.eq("connectionId", connection._id)).unique();
      await runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, action,
        origin: "app", operationId, targetPublicId: publicId, expectedRevision, input: {} }, async ({ now }) => {
        const nonce = crypto.randomUUID();
        const stateHash = await sha256(utf8.encode(await authorizationState(provider, nonce)));
        const prior = await pending();
        const attempt = { connectionId: connection._id, workspaceId, userId, connectionRevision: expectedRevision, secretRevision,
          operationId: operationId.toLowerCase(), nonce, stateHash, expiresAt: now + lifetimeMs,
          clientId: config.clientId, redirectUri: config.redirectUri };
        if (prior) await ctx.db.delete(prior._id);
        if (provider === "linear") await ctx.db.insert("linearAuthorizationAttempts", attempt);
        else if (provider === "outlook" && config.tenantId) {
          if (connection.outlookTenantId === undefined) await ctx.db.patch(connection._id, { outlookTenantId: config.tenantId });
          await ctx.db.insert("outlookAuthorizationAttempts", { ...attempt, tenantId: config.tenantId });
        } else if (provider === "github" && config.appId && consentHash) {
          await ctx.db.insert("githubAuthorizationAttempts", { ...attempt, appId: config.appId, consentHash });
        } else return unavailable();
        return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId,
          beforeRevision: expectedRevision, revision: expectedRevision };
      });
      const attempt = await pending();
      if (!attempt || attempt.operationId !== operationId.toLowerCase() || attempt.claimedAt !== undefined ||
          attempt.expiresAt <= Date.now() || attempt.secretRevision !== secretRevision ||
          !configMatches(attempt, config) || ("consentHash" in attempt && consentHash !== attempt.consentHash)) return unavailable();
      const state = await authorizationState(provider, attempt.nonce);
      if (await sha256(utf8.encode(state)) !== attempt.stateHash) return unavailable();
      return { authorizationUrl: await authorizationUrl(config, state, await authorizationChallenge(provider, attempt.nonce), attempt.nonce) };
    },
  });

  async function loadAttempt(ctx: MutationCtx, stateHash: string) {
    if (!/^[a-f0-9]{64}$/.test(stateHash)) return unavailable();
    const attempt = await ctx.db.query(table).withIndex("by_state_hash", q =>
      q.eq("stateHash", stateHash)).unique();
    if (!attempt || attempt.expiresAt <= Date.now()) return unavailable();
    const config = readConfig();
    if (!configMatches(attempt, config) ||
        await sha256(utf8.encode(await authorizationState(provider, attempt.nonce))) !== stateHash) return unavailable();
    const connection = await ctx.db.get("integrationConnections", attempt.connectionId);
    if (!connection || connection.workspaceId !== attempt.workspaceId || connection.userId !== attempt.userId ||
        connection.revision !== attempt.connectionRevision ||
        ("tenantId" in attempt && connection.outlookTenantId !== attempt.tenantId) ||
        ("consentHash" in attempt && attempt.consentHash !== await githubConsentHash(connection))) return unavailable();
    await authorize(ctx.db, attempt.workspaceId, attempt.userId, "manage");
    if (attempt.secretRevision !== await currentSecretRevision(ctx, connection)) return unavailable();
    return { attempt, connection };
  }

  const claim = internalMutation({
    args: { stateHash: v.string() },
    handler: async (ctx, { stateHash }) => {
      const { attempt, connection } = await loadAttempt(ctx, stateHash);
      if (attempt.claimedAt !== undefined) return unavailable();
      await ctx.db.patch(attempt._id, { claimedAt: Date.now() });
      const { _id, workspaceId, userId, accountId, requestedScopes, scopeIds, metadataPolicy } = connection;
      return { nonce: attempt.nonce, expectedSecretRevision: attempt.secretRevision,
        clientId: attempt.clientId, redirectUri: attempt.redirectUri, ...("tenantId" in attempt ? { tenantId: attempt.tenantId } : {}),
        ...("appId" in attempt ? { appId: attempt.appId } : {}),
        binding: { _id, workspaceId, userId, provider, accountId, requestedScopes, scopeIds, metadataPolicy } };
    },
  });

  const finish = internalMutation({
    args: { stateHash: v.string(), accountId: v.string(), grantedScopes: v.array(v.string()), sealed: v.string(), iv: v.string() },
    returns: v.null(),
    handler: async (ctx, { stateHash, ...grant }) => {
      const { attempt, connection } = await loadAttempt(ctx, stateHash);
      if (attempt.claimedAt === undefined) return unavailable();
      await storeProviderCredential(ctx, { ...grant, provider, workspaceId: attempt.workspaceId,
        connectionId: connection._id, expectedConnectionRevision: attempt.connectionRevision,
        expectedSecretRevision: attempt.secretRevision });
      await ctx.db.delete(attempt._id);
      return null;
    },
  });
  return { start, claim, finish };
}
