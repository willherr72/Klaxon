import { ConvexError } from "convex/values";
import { base64url } from "jose";
import type { Doc } from "../_generated/dataModel";
import { validGithubInstallationId, validGithubRepositories, validGrantedScopes, validRepository } from "./connectionPolicy";

export type GithubInstallationBinding = {
  appId: string; clientId: string; installationId: string; userId: number; login: string;
  repositories: { name: string; id: number }[];
};
/** The GitHub user a personal access token belongs to, verified when it was connected. */
export type GithubTokenUser = { id: number; login: string };
export type ProviderTokens = { accessToken: string; refreshToken?: string; expiresAt?: number;
  githubInstallation?: GithubInstallationBinding; githubUser?: GithubTokenUser };
type Envelope = { iv: string; sealed: string };
type Binding = Pick<Doc<"integrationConnections">, "_id" | "workspaceId" | "userId" | "provider" |
  "accountId" | "requestedScopes" | "scopeIds" | "metadataPolicy">;
const utf8 = new TextEncoder();

function unavailable(): never {
  throw new ConvexError("PROVIDER_SECRET_UNAVAILABLE");
}

function decode(value: string) {
  if (!value || value.length > 49_152 || !/^[A-Za-z0-9_-]+$/.test(value)) return unavailable();
  const bytes = new Uint8Array(base64url.decode(value));
  if (base64url.encode(bytes) !== value) return unavailable();
  return bytes;
}

export function validGithubAdminLogin(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/u.test(value);
}

export function installationBinding(row: { accountId: string; requestedScopes?: string[]; scopeIds: string[] },
  proof: GithubInstallationBinding): GithubInstallationBinding {
  if (!proof || !validGithubInstallationId(proof.appId) ||
      !validGithubInstallationId(proof.installationId) || proof.installationId !== row.accountId ||
      typeof proof.clientId !== "string" || !/^[A-Za-z0-9._-]{1,256}$/u.test(proof.clientId) ||
      !Number.isSafeInteger(proof.userId) || proof.userId <= 0 || !validGithubAdminLogin(proof.login) ||
      !validGrantedScopes("github", row.requestedScopes, row.requestedScopes) || !validGithubRepositories(row.scopeIds) ||
      !Array.isArray(proof.repositories) || proof.repositories.length !== row.scopeIds.length) return unavailable();
  const wanted = new Set(row.scopeIds.map(name => name.toLowerCase()));
  const ids = new Set<number>();
  const repositories = proof.repositories.map(repo => {
    if (typeof repo?.name !== "string" || !validRepository(repo.name) || !wanted.delete(repo.name.toLowerCase()) ||
        !Number.isSafeInteger(repo.id) || repo.id <= 0 || ids.has(repo.id)) return unavailable();
    ids.add(repo.id);
    return { name: repo.name.toLowerCase(), id: repo.id };
  });
  return { appId: proof.appId, clientId: proof.clientId, installationId: proof.installationId,
    userId: proof.userId, login: proof.login, repositories };
}

function validate(row: Binding, payload: ProviderTokens): ProviderTokens {
  const validToken = (token: unknown) => typeof token === "string" && /^[!-~]{1,8192}$/.test(token);
  if (!payload || !validToken(payload.accessToken) ||
      (payload.refreshToken !== undefined && !validToken(payload.refreshToken)) ||
      (payload.expiresAt !== undefined && (!Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= 0))) return unavailable();
  if (payload.githubInstallation !== undefined && (row.provider !== "github" || payload.refreshToken !== undefined || payload.expiresAt === undefined)) return unavailable();
  const user = payload.githubUser;
  // A personal access token is bound to the consented GitHub login. It neither refreshes nor expires on a schedule.
  if (user !== undefined && (row.provider !== "github" || payload.githubInstallation !== undefined ||
      payload.refreshToken !== undefined || payload.expiresAt !== undefined || !user ||
      !Number.isSafeInteger(user.id) || user.id <= 0 || !validGithubAdminLogin(user.login) ||
      user.login.toLowerCase() !== row.accountId.toLowerCase())) return unavailable();
  return { accessToken: payload.accessToken, refreshToken: payload.refreshToken, expiresAt: payload.expiresAt,
    ...(payload.githubInstallation !== undefined && { githubInstallation: installationBinding(row, payload.githubInstallation) }),
    ...(user !== undefined && { githubUser: { id: user.id, login: user.login } }) };
}

function aad(row: Binding, revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 1 || !row.requestedScopes?.length) return unavailable();
  return utf8.encode(JSON.stringify(["klaxon-provider-v1", row.workspaceId, row._id, row.userId, row.provider,
    row.accountId, [...row.requestedScopes].sort(), [...row.scopeIds].sort(), row.metadataPolicy ?? null, revision]));
}

async function storageKey(usage: "encrypt" | "decrypt") {
  // The Node action executor installs its deployment environment per invocation.
  const key = decode(process.env.KLAXON_PROVIDER_STORAGE_KEY ?? "");
  if (key.length !== 32) return unavailable();
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, [usage]);
}

export async function sealProviderBytes(additionalData: Uint8Array<ArrayBuffer>, clear: Uint8Array<ArrayBuffer>): Promise<Envelope> {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, await storageKey("encrypt"), clear);
    return { iv: base64url.encode(iv), sealed: base64url.encode(new Uint8Array(sealed)) };
  } catch { return unavailable(); }
}

export async function openProviderBytes(additionalData: Uint8Array<ArrayBuffer>, envelope: Envelope): Promise<ArrayBuffer> {
  try {
    const iv = decode(envelope.iv);
    if (iv.length !== 12) return unavailable();
    return await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, await storageKey("decrypt"), decode(envelope.sealed));
  } catch { return unavailable(); }
}

// Provider adapters seal callback material before crossing a registered Convex function boundary.
export async function sealProviderTokens(row: Binding, revision: number, tokens: ProviderTokens): Promise<Envelope> {
  return sealProviderBytes(aad(row, revision), utf8.encode(JSON.stringify(validate(row, tokens))));
}

export async function openProviderTokens(row: Binding, revision: number, envelope: Envelope): Promise<ProviderTokens> {
  try {
    const clear = await openProviderBytes(aad(row, revision), envelope);
    return validate(row, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clear)));
  } catch { return unavailable(); }
}
