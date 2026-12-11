import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";

export async function providerTitleDigest(title: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(title)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

const scopePolicy = {
  linear: ["read", "write"],
  outlook: ["Calendars.ReadBasic"],
  github: ["pull_requests:read", "checks:read"],
  ical: ["calendar:read"],
} as const;

export function validRepository(repository: string) {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u.test(repository) &&
    ![".", ".."].includes(repository.split("/")[1]);
}

export function validGithubRepositories(repositories: readonly string[]) {
  return repositories.length > 0 && repositories.length <= 64 && repositories.every(validRepository) &&
    new Set(repositories.map(repo => repo.toLowerCase())).size === repositories.length;
}

export function validGithubInstallationId(value: string) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && String(id) === value;
}

export function validGrantedScopes(provider: string, requested: readonly string[] | undefined, granted: readonly string[] | undefined) {
  if (!Object.hasOwn(scopePolicy, provider) || !requested?.length || !granted?.length) return false;
  const allowed: readonly string[] = scopePolicy[provider as keyof typeof scopePolicy];
  return requested.includes(allowed[0]) && requested.length <= allowed.length &&
    requested.every(scope => allowed.includes(scope)) && new Set(requested).size === requested.length &&
    granted.length === requested.length && requested.every(scope => granted.includes(scope));
}

export async function canReadLinearMirror(db: DatabaseReader, source: Doc<"integrationConnections"> | null,
  workspaceId: Id<"workspaces">, ownerId: Id<"users">, countBytes?: (row: object) => void) {
  if (!source || source.userId !== ownerId || source.workspaceId !== workspaceId || source.provider !== "linear" ||
      source.state === "disconnected" || !source.secretRef || !source.scopeIds.length ||
      !validGrantedScopes("linear", source.requestedScopes, source.grantedScopes)) return false;
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", source._id)).unique();
  if (secret) countBytes?.(secret);
  return secret?._id === source.secretRef;
}

export async function canInspectOutlook(db: DatabaseReader, connection: Doc<"integrationConnections">) {
  if (connection.provider !== "outlook" || connection.state === "disconnected" || !connection.secretRef ||
      connection.scopeIds.length > 64 || !validGrantedScopes("outlook", connection.requestedScopes, connection.grantedScopes)) return false;
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
  return secret?._id === connection.secretRef;
}

export function consentPolicy(provider: keyof typeof scopePolicy, accountId: string, scopeIds: string[],
  requestedScopes: string[], metadataPolicy?: "busy_only" | "minimal") {
  // Opaque IDs are exact-match resource selectors. Wildcards and free-text queries are not selectors.
  const id = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;
  if (!id.test(accountId) || !scopeIds.length || scopeIds.length > 64 || new Set(scopeIds).size !== scopeIds.length ||
      scopeIds.some(value => !id.test(value)) || !validGrantedScopes(provider, requestedScopes, requestedScopes) ||
      (provider === "github" && !validGithubRepositories(scopeIds)) ||
      (metadataPolicy === "busy_only" && provider !== "outlook")) {
    throw new ConvexError({ code: "INVALID_CONNECTION_CONSENT" });
  }
  return { accountId, scopeIds: [...scopeIds].sort(), requestedScopes: [...requestedScopes].sort(),
    metadataPolicy: metadataPolicy ?? (provider === "outlook" ? "busy_only" : "minimal") };
}
