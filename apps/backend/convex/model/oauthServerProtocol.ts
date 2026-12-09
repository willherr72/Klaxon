import { base64url, createLocalJWKSet, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, SignJWT, type CryptoKey } from "jose";
import { ConvexError } from "convex/values";
import { agentScopeNames, type AgentScope } from "./agentScopes";
import type { VerifiedOAuth } from "./agentOAuth";
import type { ServerConfig } from "./oauthServerConfig";

export const accessTokenSeconds = 3600;
export const codeLifetimeMs = 60_000;
export const requestLifetimeMs = 10 * 60_000;
export const refreshIdleMs = 90 * 24 * 60 * 60_000;
export const maxAccessTokenLength = 4096;

// 32 random bytes, base64url: 43 characters.
export const handlePattern = /^[A-Za-z0-9_-]{43}$/u;
export const codePattern = /^kxa_[A-Za-z0-9_-]{43}$/u;
export const refreshPattern = /^kxr_[A-Za-z0-9_-]{43}$/u;
export const clientIdPattern = /^kxc_[A-Za-z0-9_-]{22}$/u;
export const challengePattern = /^[A-Za-z0-9_-]{43}$/u;
export const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/u;
export const grantKeyPattern = /^[A-Za-z0-9_-]{22}$/u;

const encoder = new TextEncoder();

export function randomToken(bytes = 32) {
  return base64url.encode(crypto.getRandomValues(new Uint8Array(bytes)));
}

export const newCode = () => "kxa_" + randomToken();
export const newRefreshToken = () => "kxr_" + randomToken();
export const newClientId = () => "kxc_" + randomToken(16);
export const newGrantKey = () => randomToken(16);

export async function digest(value: string) {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

// A stable opaque subject for a Klaxon user, so tokens never carry internal IDs.
export function subjectFor(userId: string) {
  return digest("klaxon-oauth-subject:" + userId).then(value => "kxu_" + value);
}

export type RequestedScopes = { scopes: AgentScope[] } | { error: "invalid_scope" };

// Space-delimited scopes (RFC 6749 3.3). `offline_access` is accepted and
// ignored: Klaxon always issues a rotating refresh token. An omitted scope
// requests every agent scope; the owner can narrow them on the consent page.
export function requestedScopes(value: string | null): RequestedScopes {
  if (value === null) return { scopes: [...agentScopeNames] };
  if (value.length > 512 || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/u.test(value)) {
    return { error: "invalid_scope" };
  }
  const requested = new Set(value.split(" "));
  if ([...requested].some(scope => scope !== "offline_access" && !(agentScopeNames as string[]).includes(scope))) {
    return { error: "invalid_scope" };
  }
  // Asking only for a refresh token (Gemini) is asking for no particular permission: the owner chooses, as with no scope.
  if (requested.size === 1 && requested.has("offline_access")) return { scopes: [...agentScopeNames] };
  const scopes = agentScopeNames.filter(scope => requested.has(scope));
  return scopes.length ? { scopes } : { error: "invalid_scope" };
}

export function sameScopes(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every(scope => right.includes(scope));
}

const keys = new Map<string, Promise<CryptoKey | Uint8Array>>();

function signingKey(config: ServerConfig) {
  const id = config.signingKey.kid + ":" + config.signingKey.n;
  let key = keys.get(id);
  if (!key) {
    key = importJWK(config.signingKey, "RS256");
    keys.set(id, key);
    key.catch(() => keys.delete(id));
  }
  return key;
}

export async function signAccessToken(config: ServerConfig, claims: {
  subject: string; clientId: string; scopes: readonly string[]; grantKey: string; notAfter: number;
}) {
  const now = Math.floor(Date.now() / 1000);
  const expires = Math.min(now + accessTokenSeconds, Math.floor(claims.notAfter / 1000));
  if (expires <= now) throw new Error("Grant expired");
  const scope = agentScopeNames.filter(name => claims.scopes.includes(name)).join(" ");
  const token = await new SignJWT({ client_id: claims.clientId, scope, grant_id: claims.grantKey })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: config.signingKey.kid })
    .setIssuer(config.issuer).setAudience(config.resource).setSubject(claims.subject)
    .setIssuedAt(now).setExpirationTime(expires).setJti(crypto.randomUUID())
    .sign(await signingKey(config));
  return { access_token: token, token_type: "Bearer", expires_in: expires - now, scope };
}

// Reads the unverified issuer to choose the verification path. Nothing from
// the token is trusted until verifyAccessToken succeeds.
export function unverifiedIssuer(token: string) {
  try {
    const { iss } = decodeJwt(token);
    return typeof iss === "string" ? iss : undefined;
  } catch { return; }
}

const subjectPattern = /^kxu_[A-Za-z0-9_-]{43}$/u;

export async function verifyAccessToken(token: string, config: ServerConfig): Promise<VerifiedOAuth> {
  try {
    if (token.length > maxAccessTokenLength) throw new Error();
    const { alg, typ, kid, jku, jwk, x5u, x5c, crit } = decodeProtectedHeader(token);
    if (alg !== "RS256" || typ !== "at+jwt" || typeof kid !== "string" || jku !== undefined || jwk !== undefined ||
        x5u !== undefined || x5c !== undefined || crit !== undefined ||
        !config.publicKeys.some(key => key.kid === kid)) throw new Error();
    const { payload } = await jwtVerify(token, createLocalJWKSet({ keys: config.publicKeys }), {
      algorithms: ["RS256"], typ: "at+jwt", issuer: config.issuer, audience: config.resource,
      requiredClaims: ["exp", "iat", "sub", "jti", "client_id", "scope", "grant_id"],
    });
    const { sub, client_id, scope, grant_id, exp, iat, aud } = payload;
    const expiresAt = typeof exp === "number" ? exp * 1000 : NaN;
    if (typeof sub !== "string" || !subjectPattern.test(sub) || typeof client_id !== "string" ||
        !clientIdPattern.test(client_id) || typeof grant_id !== "string" || !grantKeyPattern.test(grant_id) ||
        typeof scope !== "string" || scope.length > 512 || aud !== config.resource ||
        typeof iat !== "number" || typeof exp !== "number" || exp - iat > accessTokenSeconds ||
        iat * 1000 > Date.now() + 60_000 || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error();
    const granted = scope.split(" ");
    return { issuer: config.issuer, subject: sub, clientId: client_id, grantId: grant_id,
      scopes: agentScopeNames.filter(value => granted.includes(value)), expiresAt };
  } catch {
    throw new ConvexError("AGENT_UNAUTHORIZED");
  }
}

// application/x-www-form-urlencoded bodies up to 8 KiB.
export async function readForm(request: Request, limit = 8192) {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return;
  if (Number(request.headers.get("content-length")) > limit) return;
  const reader = request.body?.getReader();
  if (!reader) return new URLSearchParams();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => undefined);
        return;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
  } catch { return; } finally {
    reader.releaseLock();
  }
}

// Returns the single value of a parameter, null when absent, or undefined when repeated.
export function single(params: URLSearchParams, name: string) {
  const values = params.getAll(name);
  return values.length > 1 ? undefined : values[0] ?? null;
}

export function hasRepeats(params: URLSearchParams, except: readonly string[] = []) {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (except.includes(key)) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function cookie(request: Request, name: string) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}
