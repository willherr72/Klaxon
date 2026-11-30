import { ConvexError, type Infer, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, QueryCtx } from "../_generated/server";
import { authorize } from "./access";
import { consentPolicy, validGrantedScopes } from "./connectionPolicy";
import { sha256 } from "./operations";
import { openProviderBytes, sealProviderBytes } from "./providerTokens";

type Connection = Doc<"integrationConnections">;
const utf8 = new TextEncoder();
export const linearWebhookProof = v.object({
  workspaceId: v.id("workspaces"), userId: v.id("users"), connectionId: v.id("integrationConnections"),
  connectionRevision: v.number(), webhookId: v.string(), organizationId: v.string(), hookRevision: v.number(),
});
export type LinearWebhookProof = Infer<typeof linearWebhookProof>;

export function canonicalLinearWebhookId(id: string) {
  return id.length === 36 && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)
    ? id.toLowerCase() : null;
}

function additionalData(proof: LinearWebhookProof) {
  return utf8.encode(JSON.stringify(["klaxon-linear-webhook-v1", proof.workspaceId, proof.userId, proof.connectionId,
    proof.webhookId, proof.organizationId, proof.hookRevision]));
}

export function sealLinearWebhookSecret(proof: LinearWebhookProof, signingSecret: string) {
  if (signingSecret.length < 16 || signingSecret.length > 512 || /[^!-~]/.test(signingSecret))
    throw new ConvexError("LINEAR_WEBHOOK_INVALID");
  return sealProviderBytes(additionalData(proof), utf8.encode(signingSecret));
}

export async function openLinearWebhookSecret(binding: { proof: LinearWebhookProof; iv: string; sealed: string }) {
  const bytes = await openProviderBytes(additionalData(binding.proof), binding);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// Called after authorizing the owning member. Check both consent and the actual credential assignment.
export async function activeLinearConsent(db: DatabaseReader, row: Connection) {
  if (row.provider !== "linear" || row.state !== "active" || !row.secretRef || !row.requestedScopes ||
      !validGrantedScopes("linear", row.requestedScopes, row.grantedScopes)) return false;
  try {
    consentPolicy("linear", row.accountId, row.scopeIds, row.requestedScopes, row.metadataPolicy);
  } catch (error) {
    if (error instanceof ConvexError) return false;
    throw error;
  }
  const credential = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", row._id)).unique();
  return credential?._id === row.secretRef;
}

export async function claimFor(db: DatabaseReader, webhookId: string) {
  const webhookIdHash = await sha256(utf8.encode(webhookId));
  const claim = await db.query("linearWebhookClaims").withIndex("by_webhook_hash", q => q.eq("webhookIdHash", webhookIdHash)).unique();
  return { claim, webhookIdHash };
}

export async function currentWebhook(db: DatabaseReader, webhookId: string) {
  const canonicalId = canonicalLinearWebhookId(webhookId);
  if (!canonicalId) return null;
  const { claim } = await claimFor(db, canonicalId);
  if (!claim?.registration || claim.registration.webhookId !== canonicalId) return null;
  const row = await db.get("integrationConnections", claim.connectionId);
  if (!row || row.linearWebhookClaimId !== claim._id || !row.linearWebhookRevision) return null;
  try {
    await authorize(db, row.workspaceId, row.userId, "manage");
  } catch (error) {
    if (error instanceof ConvexError) return null;
    throw error;
  }
  if (!await activeLinearConsent(db, row)) return null;
  const { organizationId, iv, sealed } = claim.registration;
  const proof: LinearWebhookProof = { workspaceId: row.workspaceId, userId: row.userId, connectionId: row._id,
    connectionRevision: row.revision, webhookId: canonicalId, organizationId, hookRevision: row.linearWebhookRevision };
  return { row, proof, iv, sealed };
}

export async function requireCurrentLinearWebhook(ctx: Pick<QueryCtx, "db">, proof: LinearWebhookProof) {
  const current = await currentWebhook(ctx.db, proof.webhookId);
  if (!current) return null;
  const actual = current.proof;
  return actual.workspaceId === proof.workspaceId && actual.userId === proof.userId && actual.connectionId === proof.connectionId &&
    actual.connectionRevision === proof.connectionRevision && actual.hookRevision === proof.hookRevision &&
    actual.organizationId === proof.organizationId && actual.webhookId === proof.webhookId ? current.row : null;
}

export async function revokeLinearWebhook(db: DatabaseWriter, row: Connection) {
  if (!row.linearWebhookClaimId) return;
  const claim = await db.get("linearWebhookClaims", row.linearWebhookClaimId);
  if (claim?.connectionId === row._id) await db.patch(claim._id, { registration: undefined });
  await db.patch(row._id, { linearWebhookClaimId: undefined, linearWebhookRevision: (row.linearWebhookRevision ?? 0) + 1 });
}
