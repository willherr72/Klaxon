import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Db = MutationCtx["db"];

export async function deleteGrantSecrets(db: Db, grantId: Id<"oauthGrants">) {
  for (const row of await db.query("oauthRefreshTokens").withIndex("by_grant_issued", q => q.eq("grantId", grantId)).take(64)) {
    await db.delete("oauthRefreshTokens", row._id);
  }
  for (const row of await db.query("oauthCodes").withIndex("by_grant", q => q.eq("grantId", grantId)).take(64)) {
    await db.delete("oauthCodes", row._id);
  }
}

export async function revokeCredential(db: Db, credential: Doc<"agentCredentials"> | null, now: number) {
  if (!credential || credential.revokedAt !== undefined) return;
  await db.patch("agentCredentials", credential._id, { revokedAt: now, updatedAt: now, revision: credential.revision + 1 });
}

// Revokes the whole grant: its credential (so issued access tokens fail at
// the next MCP call), its refresh tokens and its unredeemed codes.
export async function revokeGrant(db: Db, grant: Doc<"oauthGrants">, now: number) {
  if (grant.revokedAt === undefined) await db.patch("oauthGrants", grant._id, { revokedAt: now, updatedAt: now });
  await revokeCredential(db, await db.get("agentCredentials", grant.credentialId), now);
  await deleteGrantSecrets(db, grant._id);
}

export async function revokeGrantsForCredential(db: Db, credentialId: Id<"agentCredentials">, now: number) {
  for (const grant of await db.query("oauthGrants").withIndex("by_credential", q => q.eq("credentialId", credentialId)).take(16)) {
    await revokeGrant(db, grant, now);
  }
}
