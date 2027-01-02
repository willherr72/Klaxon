import { ConvexError, v } from "convex/values";
import { components } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { MAX_LIFETIME_MS } from "./agentCredentials";
import { authorize } from "./model/access";
import { agentScopeNames } from "./model/agentScopes";
import { allowedRedirect, serverConfig } from "./model/oauthServerConfig";
import { deleteGrantSecrets, revokeCredential, revokeGrant } from "./model/oauthServerStore";
import { codeLifetimeMs, digest, refreshIdleMs, requestLifetimeMs, sameScopes, subjectFor } from "./model/oauthServerProtocol";

// Storage side of the built-in OAuth authorization server. The HTTP layer
// (model/oauthServerHttp.ts) generates every secret with the action runtime's
// CSPRNG and passes only digests here.

type Db = MutationCtx["db"];
const minute = 60_000;
const limits = {
  registrationsPerHour: 20,
  unauthorizedClients: 50,
  clients: 500,
  pendingPerClient: 20,
  pending: 500,
  requestFailures: 5,
  userFailures: 10,
  clientFailures: 30,
  failureWindowMs: 15 * minute,
  unauthorizedClientMs: 24 * 60 * minute,
  refreshHistory: 20,
  refreshRetryMs: minute,
};

// True while any owner has a pairing window open.
async function pairingOpen(db: QueryCtx["db"], now: number) {
  return !!await db.query("oauthPairings").withIndex("by_armed_until", q => q.gt("armedUntil", now)).first();
}

function requireConfig() {
  const config = serverConfig();
  if (!config) throw new ConvexError("OAUTH_SERVER_DISABLED");
  return config;
}

async function sweep(db: Db, now: number) {
  for (const row of await db.query("oauthRequests").withIndex("by_expiry", q => q.lte("expiresAt", now)).take(16)) {
    await db.delete("oauthRequests", row._id);
  }
  for (const row of await db.query("oauthCodes").withIndex("by_expiry", q => q.lte("expiresAt", now)).take(16)) {
    await db.delete("oauthCodes", row._id);
  }
  for (const row of await db.query("oauthRefreshTokens").withIndex("by_expiry", q => q.lte("expiresAt", now)).take(16)) {
    await db.delete("oauthRefreshTokens", row._id);
  }
  for (const row of await db.query("oauthThrottles").withIndex("by_resets", q => q.lte("resetsAt", now)).take(16)) {
    await db.delete("oauthThrottles", row._id);
  }
  for (const row of await db.query("oauthPairings").withIndex("by_armed_until", q => q.lte("armedUntil", now)).take(8)) {
    await db.delete("oauthPairings", row._id);
  }
  for (const row of await db.query("oauthClients").withIndex("by_authorized_created", q =>
    q.eq("authorizedAt", undefined).lt("createdAt", now - limits.unauthorizedClientMs)).take(8)) {
    await db.delete("oauthClients", row._id);
  }
}

async function exhausted(db: Db, key: string, limit: number, now: number) {
  const row = await db.query("oauthThrottles").withIndex("by_key", q => q.eq("key", key)).unique();
  return !!row && row.resetsAt > now && row.count >= limit;
}

async function charge(db: Db, key: string, windowMs: number, now: number) {
  const row = await db.query("oauthThrottles").withIndex("by_key", q => q.eq("key", key)).unique();
  if (!row) await db.insert("oauthThrottles", { key, count: 1, resetsAt: now + windowMs });
  else if (row.resetsAt <= now) await db.patch("oauthThrottles", row._id, { count: 1, resetsAt: now + windowMs });
  else await db.patch("oauthThrottles", row._id, { count: row.count + 1 });
}

async function clientFor(db: QueryCtx["db"], clientId: string) {
  return db.query("oauthClients").withIndex("by_client_id", q => q.eq("clientId", clientId)).unique();
}

function usableRedirect(client: Doc<"oauthClients"> | null, redirectUri: string) {
  const config = serverConfig();
  return !!config && !!client && client.redirectUris.includes(redirectUri) && allowedRedirect(config, redirectUri);
}

async function activeCredential(db: Db, grant: Doc<"oauthGrants"> | null, grantKey: string, now: number) {
  if (!grant || grant.revokedAt !== undefined || grant.grantKey !== grantKey) return null;
  const credential = await db.get("agentCredentials", grant.credentialId);
  if (!credential || credential.revokedAt !== undefined || credential.expiresAt <= now ||
      credential.workspaceId !== grant.workspaceId || credential.userId !== grant.userId) return null;
  try {
    await authorize(db, credential.workspaceId, credential.userId, "read");
  } catch { return null; }
  return credential;
}

export const client = internalQuery({
  args: { clientId: v.string() },
  handler: async ({ db }, { clientId }) => {
    const row = await db.query("oauthClients").withIndex("by_client_id", q => q.eq("clientId", clientId)).unique();
    return row && { name: row.name, redirectUris: row.redirectUris, registeredAt: row.createdAt };
  },
});

export const register = internalMutation({
  args: { clientId: v.string(), name: v.string(), redirectUris: v.array(v.string()) },
  handler: async ({ db }, { clientId, name, redirectUris }) => {
    const config = requireConfig();
    const now = Date.now();
    await sweep(db, now);
    if (!redirectUris.length || !redirectUris.every(uri => allowedRedirect(config, uri))) return { error: "invalid_redirect_uri" as const };
    if (!await pairingOpen(db, now)) return { error: "pairing_closed" as const };
    if (await exhausted(db, "register", limits.registrationsPerHour, now)) return { error: "rate_limited" as const };
    await charge(db, "register", 60 * minute, now);
    // Unapproved registrations never block a new one: the oldest gives way.
    const unauthorized = await db.query("oauthClients").withIndex("by_authorized_created", q =>
      q.eq("authorizedAt", undefined)).take(limits.unauthorizedClients);
    if (unauthorized.length >= limits.unauthorizedClients) await db.delete("oauthClients", unauthorized[0]._id);
    const total = await db.query("oauthClients").take(limits.clients);
    if (total.length >= limits.clients) return { error: "capacity" as const };
    if (await clientFor(db, clientId)) throw new Error("Client ID collision");
    await db.insert("oauthClients", { clientId, name, redirectUris, createdAt: now });
    return { createdAt: now };
  },
});

const requestArgs = {
  handleHash: v.string(), browserHash: v.string(), clientId: v.string(), redirectUri: v.string(),
  codeChallenge: v.string(), scopes: v.array(v.string()), state: v.optional(v.string()),
};

export const begin = internalMutation({
  args: requestArgs,
  handler: async ({ db }, request) => {
    requireConfig();
    const now = Date.now();
    await sweep(db, now);
    const owner = await clientFor(db, request.clientId);
    if (!usableRedirect(owner, request.redirectUri)) return { ok: false as const, error: "invalid_client" as const };
    if (!await pairingOpen(db, now)) return { ok: false as const, error: "pairing_closed" as const };
    const clientApproved = owner!.authorizedAt !== undefined;
    const forClient = await db.query("oauthRequests").withIndex("by_client_expiry", q =>
      q.eq("clientId", request.clientId).gt("expiresAt", now)).take(limits.pendingPerClient);
    const approved = clientApproved ? await db.query("oauthRequests").withIndex("by_approved_expiry", q =>
      q.eq("clientApproved", true).gt("expiresAt", now)).take(limits.pending) : [];
    if (forClient.length >= limits.pendingPerClient || approved.length >= limits.pending) return { ok: false as const, error: "busy" as const };
    await db.insert("oauthRequests", { ...request, clientApproved, stage: "signin", failures: 0, expiresAt: now + requestLifetimeMs });
    return { ok: true as const };
  },
});

// Loads and consumes a pending request handle. A wrong browser binding leaves
// the request untouched for the browser that owns it.
async function takeRequest(db: Db, handleHash: string, browserHash: string, stage: "signin" | "consent" | "any", now: number) {
  const request = await db.query("oauthRequests").withIndex("by_handle", q => q.eq("handleHash", handleHash)).unique();
  if (!request || request.browserHash !== browserHash) return null;
  await db.delete("oauthRequests", request._id);
  if (request.expiresAt <= now || (stage !== "any" && request.stage !== stage)) return null;
  const owner = await clientFor(db, request.clientId);
  if (!owner || !usableRedirect(owner, request.redirectUri)) return null;
  return { request, client: owner };
}

function view(request: Doc<"oauthRequests">, client: Doc<"oauthClients">) {
  return { clientName: client.name, registeredAt: client.createdAt, redirectUri: request.redirectUri, scopes: request.scopes,
    state: request.state };
}

async function successor(db: Db, request: Doc<"oauthRequests">, fields: Partial<Doc<"oauthRequests">>) {
  const { _id, _creationTime, ...rest } = request;
  await db.insert("oauthRequests", { ...rest, ...fields });
}

async function ownedWorkspaces(db: Db, userId: Id<"users">) {
  const memberships = await db.query("memberships").withIndex("by_user_workspace", q => q.eq("userId", userId)).take(100);
  const workspaces = [];
  for (const membership of memberships) {
    if (membership.role !== "owner") continue;
    const workspace = await db.get("workspaces", membership.workspaceId);
    if (workspace && workspace.ownerId === userId) workspaces.push({ publicId: workspace.publicId, name: workspace.name });
  }
  return workspaces.sort((a, b) => a.name.localeCompare(b.name) || a.publicId.localeCompare(b.publicId));
}

export const signIn = internalMutation({
  args: { handleHash: v.string(), browserHash: v.string(), nextHandleHash: v.string(), username: v.string(), password: v.string() },
  handler: async (ctx, { handleHash, browserHash, nextHandleHash, username, password }) => {
    requireConfig();
    const { db } = ctx;
    const now = Date.now();
    const taken = await takeRequest(db, handleHash, browserHash, "signin", now);
    if (!taken) return { kind: "invalid" as const };
    const { request, client: owner } = taken;
    const bounded = username.length > 0 && username.length <= 200 && password.length > 0 && password.length <= 200;
    const rawId = bounded ? await ctx.runQuery(components.authUsername.public.getUserIdByUsername, { username }) : null;
    const userId = rawId === null ? null : db.normalizeId("users", rawId);
    // Spelling variants of one account share its budget.
    const userKey = "signin-user:" + (userId ?? await digest(username.normalize("NFKC").trim().toLowerCase()));
    const clientKey = "signin-client:" + request.clientId;
    const failures = request.failures + 1;
    const fail = async (error: "credentials" | "throttled") => {
      if (error === "credentials") {
        await charge(db, userKey, limits.failureWindowMs, now);
        await charge(db, clientKey, limits.failureWindowMs, now);
      }
      if (failures >= limits.requestFailures) return { kind: "ended" as const, ...view(request, owner) };
      await successor(db, request, { handleHash: nextHandleHash, failures });
      return { kind: "signin" as const, error, ...view(request, owner) };
    };
    if (await exhausted(db, userKey, limits.userFailures, now) || await exhausted(db, clientKey, limits.clientFailures, now)) {
      return fail("throttled");
    }
    if (!userId || !await db.get("users", userId)) return fail("credentials");
    // Verify without minting a Convex Auth session. The provider applies its
    // own per-user token bucket in addition to these budgets.
    let verified;
    try {
      verified = await ctx.runMutation(components.authPassword.public.verifyPassword, { userId, password });
    } catch {
      return fail("credentials");
    }
    // The provider's own per-account limit exists only for real accounts, so
    // it reads exactly like a wrong password. Only Klaxon's budgets, which
    // treat real and unknown names alike, produce "throttled".
    if (!verified.success) return fail("credentials");
    await successor(db, request, { handleHash: nextHandleHash, stage: "consent", userId, expiresAt: Math.min(request.expiresAt, now + requestLifetimeMs) });
    return { kind: "consent" as const, ...view(request, owner), workspaces: await ownedWorkspaces(db, userId) };
  },
});

async function issueGrant(db: Db, input: {
  issuer: string; subject: string; clientId: string; clientName: string; userId: Id<"users">;
  workspaceId: Id<"workspaces">; scopes: string[]; grantKey: string; credentialTokenHash: string; now: number;
}) {
  const { issuer, subject, clientId, userId, workspaceId, scopes, grantKey, now } = input;
  const principal = { issuer, subject, clientId };
  const existing = await db.query("oauthGrants").withIndex("by_principal", q =>
    q.eq("issuer", issuer).eq("subject", subject).eq("clientId", clientId)).unique();
  const previous = existing && await db.get("agentCredentials", existing.credentialId);
  const reusable = !!existing && existing.revokedAt === undefined && !!previous && previous.revokedAt === undefined &&
    previous.expiresAt > now + minute && previous.workspaceId === workspaceId && previous.userId === userId &&
    sameScopes(previous.scopes, scopes);
  if (existing) await deleteGrantSecrets(db, existing._id);
  let credentialId = previous?._id;
  if (!reusable || !credentialId) {
    await revokeCredential(db, previous, now);
    credentialId = await db.insert("agentCredentials", {
      workspaceId, userId, publicId: crypto.randomUUID(), label: (input.clientName + " (OAuth sign-in)").slice(0, 100),
      scopes, expiresAt: now + MAX_LIFETIME_MS, tokenHash: input.credentialTokenHash, oauthPrincipal: principal,
      revision: 1, createdAt: now, updatedAt: now,
    });
  }
  if (existing) {
    await db.patch("oauthGrants", existing._id, { userId, workspaceId, credentialId, grantKey, scopes, updatedAt: now, revokedAt: undefined });
    return existing._id;
  }
  return db.insert("oauthGrants", { ...principal, userId, workspaceId, credentialId, grantKey, scopes, createdAt: now, updatedAt: now });
}

export const decide = internalMutation({
  args: {
    handleHash: v.string(), browserHash: v.string(), approve: v.boolean(), workspacePublicId: v.optional(v.string()),
    scopes: v.array(v.string()), codeHash: v.string(), grantKey: v.string(), credentialTokenHash: v.string(),
  },
  handler: async ({ db }, args) => {
    const config = requireConfig();
    const now = Date.now();
    // Cancel works at either step; approval requires a signed-in consent step.
    const taken = await takeRequest(db, args.handleHash, args.browserHash, args.approve ? "consent" : "any", now);
    if (!taken) return { kind: "invalid" as const };
    const { request, client: owner } = taken;
    const redirect = { kind: "redirect" as const, redirectUri: request.redirectUri, state: request.state };
    if (!args.approve) return { ...redirect, error: "access_denied" as const };
    const userId = request.userId;
    if (!userId) return { kind: "invalid" as const };
    const scopes = agentScopeNames.filter(scope => args.scopes.includes(scope));
    if (!scopes.length || scopes.length !== args.scopes.length || (scopes.includes("captains:reply") && !scopes.includes("planning:read")) ||
        !scopes.every(scope => request.scopes.includes(scope))) {
      return { kind: "invalid" as const };
    }
    const workspace = args.workspacePublicId === undefined ? null
      : await db.query("workspaces").withIndex("by_public_id", q => q.eq("publicId", args.workspacePublicId!)).unique();
    if (!workspace) return { kind: "invalid" as const };
    try {
      await authorize(db, workspace._id, userId, "manage");
    } catch { return { kind: "invalid" as const }; }
    const pairing = await db.query("oauthPairings").withIndex("by_user", q => q.eq("userId", userId)).unique();
    if (!pairing || pairing.armedUntil <= now) return { kind: "closed" as const };
    // One approval per window.
    await db.delete("oauthPairings", pairing._id);
    const grantId = await issueGrant(db, {
      issuer: config.issuer, subject: await subjectFor(userId), clientId: request.clientId, clientName: owner.name, userId,
      workspaceId: workspace._id, scopes, grantKey: args.grantKey, credentialTokenHash: args.credentialTokenHash, now,
    });
    await db.insert("oauthCodes", { codeHash: args.codeHash, grantId, grantKey: args.grantKey, clientId: request.clientId,
      redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, scopes, expiresAt: now + codeLifetimeMs });
    if (owner.authorizedAt === undefined) await db.patch("oauthClients", owner._id, { authorizedAt: now });
    return { ...redirect, error: undefined };
  },
});

async function rotate(db: Db, grant: Doc<"oauthGrants">, credential: Doc<"agentCredentials">, scopes: string[],
  refreshHash: string, now: number) {
  const id = await db.insert("oauthRefreshTokens", { tokenHash: refreshHash, grantId: grant._id, grantKey: grant.grantKey,
    clientId: grant.clientId, scopes, issuedAt: now, expiresAt: Math.min(credential.expiresAt, now + refreshIdleMs) });
  // Keep a short history of used tokens for reuse detection, and no more.
  const history = await db.query("oauthRefreshTokens").withIndex("by_grant_issued", q => q.eq("grantId", grant._id))
    .order("desc").take(limits.refreshHistory + 8);
  for (const row of history.slice(limits.refreshHistory)) await db.delete("oauthRefreshTokens", row._id);
  await db.patch("oauthGrants", grant._id, { refreshedAt: now });
  return id;
}

const tokenResult = (grant: Doc<"oauthGrants">, credential: Doc<"agentCredentials">, scopes: string[]) => ({
  ok: true as const, subject: grant.subject, clientId: grant.clientId, grantKey: grant.grantKey,
  scopes: scopes.filter(scope => credential.scopes.includes(scope)), notAfter: credential.expiresAt,
});
const denied = (error: "invalid_grant" | "invalid_scope" = "invalid_grant") => ({ ok: false as const, error });

export const redeemCode = internalMutation({
  args: { codeHash: v.string(), clientId: v.string(), redirectUri: v.string(), challenge: v.string(), refreshHash: v.string() },
  handler: async ({ db }, args) => {
    requireConfig();
    const now = Date.now();
    await sweep(db, now);
    const code = await db.query("oauthCodes").withIndex("by_code", q => q.eq("codeHash", args.codeHash)).unique();
    if (!code) return denied();
    const grant = await db.get("oauthGrants", code.grantId);
    if (code.redeemedAt !== undefined) {
      // RFC 6749 4.1.2: a replayed code revokes what it issued.
      if (grant && grant.grantKey === code.grantKey) await revokeGrant(db, grant, now);
      return denied();
    }
    if (code.expiresAt <= now || code.clientId !== args.clientId || code.redirectUri !== args.redirectUri ||
        code.codeChallenge !== args.challenge) {
      await db.delete("oauthCodes", code._id);
      return denied();
    }
    const credential = await activeCredential(db, grant, code.grantKey, now);
    if (!grant || !credential) {
      await db.delete("oauthCodes", code._id);
      return denied();
    }
    await db.patch("oauthCodes", code._id, { redeemedAt: now });
    await rotate(db, grant, credential, code.scopes, args.refreshHash, now);
    return tokenResult(grant, credential, code.scopes);
  },
});

export const refresh = internalMutation({
  args: { tokenHash: v.string(), clientId: v.string(), nextHash: v.string(), scopes: v.optional(v.array(v.string())) },
  handler: async ({ db }, args) => {
    requireConfig();
    const now = Date.now();
    await sweep(db, now);
    const token = await db.query("oauthRefreshTokens").withIndex("by_token", q => q.eq("tokenHash", args.tokenHash)).unique();
    if (!token || token.clientId !== args.clientId) return denied();
    const grant = await db.get("oauthGrants", token.grantId);
    let retiredSuccessor: Doc<"oauthRefreshTokens"> | null = null;
    if (token.usedAt !== undefined) {
      // A client whose previous response was lost may retry the same token
      // for a minute, while the token issued to it is still unused. Anything
      // else is reuse of a rotated token: treat the grant as compromised.
      retiredSuccessor = token.successorId ? await db.get("oauthRefreshTokens", token.successorId) : null;
      if (now - token.usedAt > limits.refreshRetryMs || !retiredSuccessor || retiredSuccessor.usedAt !== undefined) {
        if (grant && grant.grantKey === token.grantKey) await revokeGrant(db, grant, now);
        return denied();
      }
    }
    if (token.expiresAt <= now) return denied();
    const credential = await activeCredential(db, grant, token.grantKey, now);
    if (!grant || !credential) return denied();
    if (args.scopes && (!args.scopes.length || !args.scopes.every(scope => token.scopes.includes(scope)))) return denied("invalid_scope");
    if (retiredSuccessor) await db.delete("oauthRefreshTokens", retiredSuccessor._id);
    const successorId = await rotate(db, grant, credential, token.scopes, args.nextHash, now);
    // The retry window keeps counting from the first redemption.
    await db.patch("oauthRefreshTokens", token._id, { usedAt: token.usedAt ?? now, successorId });
    return tokenResult(grant, credential, args.scopes ?? token.scopes);
  },
});

export const revokeToken = internalMutation({
  args: { tokenHash: v.string(), clientId: v.string() },
  handler: async ({ db }, { tokenHash, clientId }) => {
    requireConfig();
    const token = await db.query("oauthRefreshTokens").withIndex("by_token", q => q.eq("tokenHash", tokenHash)).unique();
    if (!token || token.clientId !== clientId) return null;
    const grant = await db.get("oauthGrants", token.grantId);
    if (grant && grant.grantKey === token.grantKey) await revokeGrant(db, grant, Date.now());
    return null;
  },
});
