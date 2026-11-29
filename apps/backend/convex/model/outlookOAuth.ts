import { ConvexError } from "convex/values";
import { base64url, createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JWK } from "jose";
import type { ProviderTokens } from "./providerTokens";
import { oauthJson, oauthRecord, validOAuthRedirect, validOAuthToken } from "./providerOAuthHttp";

export const outlookCallbackPath = "/integrations/outlook/callback";
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const graphScope = "https://graph.microsoft.com/Calendars.ReadBasic";
type Config = { clientId: string; clientSecret: string; tenantId: string; redirectUri: string };

export function outlookUnavailable(): never { throw new ConvexError({ code: "OUTLOOK_AUTHORIZATION_UNAVAILABLE" }); }

export function configuredOutlookTenant(): string | undefined {
  const tenantId = process.env.KLAXON_OUTLOOK_TENANT_ID?.toLowerCase();
  if (tenantId !== undefined && !guid.test(tenantId)) return outlookUnavailable();
  return tenantId;
}

export function outlookOAuthConfig(): Config {
  const tenantId = configuredOutlookTenant();
  const clientId = process.env.KLAXON_OUTLOOK_CLIENT_ID?.toLowerCase();
  const clientSecret = process.env.KLAXON_OUTLOOK_CLIENT_SECRET;
  const redirectUri = process.env.KLAXON_OUTLOOK_REDIRECT_URI;
  if (!tenantId || !clientId || !guid.test(clientId) || !validOAuthToken(clientSecret) ||
      !redirectUri || !validOAuthRedirect(redirectUri, outlookCallbackPath)) return outlookUnavailable();
  return { tenantId, clientId, clientSecret, redirectUri };
}

const authority = (tenantId: string) => "https://login.microsoftonline.com/" + tenantId;

export function outlookAuthorizationUrl(config: Pick<Config, "clientId" | "tenantId" | "redirectUri">,
  state: string, challenge: string, nonce: string) {
  const url = new URL(authority(config.tenantId) + "/oauth2/v2.0/authorize");
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: "code", response_mode: "query", scope: "openid profile " + graphScope,
    state, nonce, code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return url.href;
}

function basicCalendarGrant(scope: unknown) {
  if (typeof scope !== "string" || scope.length > 512) return false;
  const requested = scope.split(" ").map(s => s === graphScope ? "Calendars.ReadBasic" : s);
  return requested.includes("Calendars.ReadBasic") && new Set(requested).size === requested.length &&
    requested.every(s => s === "Calendars.ReadBasic" || s === "openid" || s === "profile");
}

async function verifyIdentity(send: typeof fetch, config: Config, idToken: string, nonce: string, accountId: string, accessToken: string) {
  const header = decodeProtectedHeader(idToken);
  if (header.alg !== "RS256" || !header.kid || header.kid.length > 256 ||
      header.jku || header.jwk || header.x5u || header.x5c) return outlookUnavailable();

  const base = authority(config.tenantId);
  const issuer = base + "/v2.0";
  const keys = await oauthJson(send, base + "/discovery/v2.0/keys",
    { method: "GET", headers: { Accept: "application/json" } }, 128 * 1024, outlookUnavailable);
  if (!Array.isArray(keys.keys) || keys.keys.length > 64) return outlookUnavailable();
  // Tenant-independent signing keys may specify Microsoft's tenant placeholder.
  const matching = keys.keys.filter(key => oauthRecord(key) && key.kid === header.kid &&
    (key.issuer === undefined || key.issuer === issuer || key.issuer === authority("{tenantid}") + "/v2.0"));
  if (matching.length !== 1) return outlookUnavailable();
  const { payload } = await jwtVerify(idToken, createLocalJWKSet({ keys: matching as JWK[] }), {
    issuer, audience: config.clientId, algorithms: ["RS256"], requiredClaims: ["exp", "iat", "sub", "tid", "oid", "nonce"],
  });
  if (payload.aud !== config.clientId || (payload.azp !== undefined && payload.azp !== config.clientId) ||
      payload.tid !== config.tenantId || payload.nonce !== nonce || typeof payload.oid !== "string" ||
      !guid.test(payload.oid.toLowerCase()) || payload.oid.toLowerCase() !== accountId.toLowerCase() ||
      typeof payload.sub !== "string" || !payload.sub.trim() ||
      typeof payload.iat !== "number" || payload.iat > Math.floor(Date.now() / 1000) + 60 ||
      (payload.ver !== undefined && payload.ver !== "2.0")) return outlookUnavailable();
  if (payload.at_hash !== undefined) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken));
    if (payload.at_hash !== base64url.encode(new Uint8Array(digest, 0, 16))) return outlookUnavailable();
  }
}

export async function exchangeOutlookAuthorization(send: typeof fetch, config: Config, code: string, verifier: string,
  nonce: string, expectedAccountId: string): Promise<ProviderTokens> {
  try {
    const token = await oauthJson(send, authority(config.tenantId) + "/oauth2/v2.0/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, grant_type: "authorization_code",
        code, code_verifier: verifier, redirect_uri: config.redirectUri }).toString(),
    }, 32 * 1024, outlookUnavailable);
    if ("error" in token || "refresh_token" in token || !basicCalendarGrant(token.scope) ||
        typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer" ||
        !validOAuthToken(token.access_token) || !validOAuthToken(token.id_token) ||
        typeof token.expires_in !== "number" || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) return outlookUnavailable();
    const expiresAt = Date.now() + token.expires_in * 1000;
    if (!Number.isSafeInteger(expiresAt)) return outlookUnavailable();
    await verifyIdentity(send, config, token.id_token, nonce, expectedAccountId, token.access_token);
    if (expiresAt <= Date.now()) return outlookUnavailable();
    return { accessToken: token.access_token, expiresAt };
  } catch { return outlookUnavailable(); }
}
