import { defineTable } from "convex/server";
import { v } from "convex/values";
import { instant } from "./values";

// Built-in OAuth authorization server storage. Codes, refresh tokens, browser
// secrets and request handles are stored only as SHA-256 digests. Every table
// has an expiry or bounded-growth path (see model/oauthServerStore.ts).
export const oauthServerTables = {
  // Dynamically registered public clients (RFC 7591). Unauthorized
  // registrations are swept a day after creation.
  oauthClients: defineTable({
    clientId: v.string(),
    name: v.string(),
    redirectUris: v.array(v.string()),
    createdAt: instant,
    authorizedAt: v.optional(instant),
  })
    .index("by_client_id", ["clientId"])
    .index("by_authorized_created", ["authorizedAt", "createdAt"]),

  // Pending authorization requests. A handle is single-use: each form step
  // consumes it and, when the flow continues, stores a successor.
  oauthRequests: defineTable({
    handleHash: v.string(),
    browserHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    scopes: v.array(v.string()),
    state: v.optional(v.string()),
    stage: v.union(v.literal("signin"), v.literal("consent")),
    userId: v.optional(v.id("users")),
    failures: v.number(),
    expiresAt: instant,
  })
    .index("by_handle", ["handleHash"])
    .index("by_expiry", ["expiresAt"])
    .index("by_client_expiry", ["clientId", "expiresAt"]),

  // The built-in binding from (issuer, subject, clientId) to the owner-issued
  // agent credential. grantKey changes on every approval, so tokens and codes
  // from a superseded approval stop working.
  oauthGrants: defineTable({
    issuer: v.string(),
    subject: v.string(),
    clientId: v.string(),
    userId: v.id("users"),
    workspaceId: v.id("workspaces"),
    credentialId: v.id("agentCredentials"),
    grantKey: v.string(),
    scopes: v.array(v.string()),
    createdAt: instant,
    updatedAt: instant,
    refreshedAt: v.optional(instant),
    revokedAt: v.optional(instant),
  })
    .index("by_principal", ["issuer", "subject", "clientId"])
    .index("by_credential", ["credentialId"]),

  oauthCodes: defineTable({
    codeHash: v.string(),
    grantId: v.id("oauthGrants"),
    grantKey: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    codeChallenge: v.string(),
    scopes: v.array(v.string()),
    expiresAt: instant,
    redeemedAt: v.optional(instant),
  })
    .index("by_code", ["codeHash"])
    .index("by_expiry", ["expiresAt"])
    .index("by_grant", ["grantId"]),

  oauthRefreshTokens: defineTable({
    tokenHash: v.string(),
    grantId: v.id("oauthGrants"),
    grantKey: v.string(),
    clientId: v.string(),
    scopes: v.array(v.string()),
    issuedAt: instant,
    expiresAt: instant,
    usedAt: v.optional(instant),
  })
    .index("by_token", ["tokenHash"])
    .index("by_grant_issued", ["grantId", "issuedAt"])
    .index("by_expiry", ["expiresAt"]),

  // Fixed-window failure and registration budgets.
  oauthThrottles: defineTable({ key: v.string(), count: v.number(), resetsAt: instant })
    .index("by_key", ["key"])
    .index("by_resets", ["resetsAt"]),
};
