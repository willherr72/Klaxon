import { ConvexError } from "convex/values";
import { linearRateLimit } from "./linearHttp";
import { oauthCallbackParams, oauthJson, oauthRecord as record, validOAuthRedirect, validOAuthToken as validToken,
  type OAuthHttpFailure } from "./providerOAuthHttp";
import type { ProviderTokens } from "./providerTokens";

export const linearCallbackPath = "/integrations/linear/callback";
type Config = { clientId: string; clientSecret: string; redirectUri: string };
type Grant = { grant_type: "authorization_code"; redirect_uri: string; code_verifier: string; code: string }
  | { grant_type: "refresh_token"; refresh_token: string };
const maxRenewedAccessLifetimeSeconds = 24 * 60 * 60;

function unavailable(): never { throw new ConvexError({ code: "LINEAR_AUTHORIZATION_UNAVAILABLE" }); }

export class LinearRenewalRateLimit extends Error {
  constructor(readonly retryAfterMs?: number) {
    super("LINEAR_RENEWAL_RATE_LIMITED");
  }
}

function rejectRenewal(failure?: OAuthHttpFailure): never {
  if (failure?.status === 429) throw new LinearRenewalRateLimit(linearRateLimit(failure.headers).retryAfterMs);
  return unavailable();
}

export function linearOAuthConfig(): Config {
  const clientId = process.env.KLAXON_LINEAR_CLIENT_ID;
  const clientSecret = process.env.KLAXON_LINEAR_CLIENT_SECRET;
  const redirectUri = process.env.KLAXON_LINEAR_REDIRECT_URI;
  if (!clientId || !/^[A-Za-z0-9._-]{1,256}$/.test(clientId) || !validToken(clientSecret) || !redirectUri) return unavailable();
  if (!validOAuthRedirect(redirectUri, linearCallbackPath)) return unavailable();
  return { clientId, clientSecret, redirectUri };
}

export function linearAuthorizationUrl(config: Pick<Config, "clientId" | "redirectUri">, state: string, challenge: string): string {
  const url = new URL("https://linear.app/oauth/authorize");
  url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code",
    scope: "read", state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return url.href;
}

export function readLinearCallback(request: Request): { state: string; code?: string } {
  return oauthCallbackParams(request, unavailable);
}

function postJson(send: typeof fetch, url: string, headers: Record<string, string>, body: string,
  reject: (failure?: OAuthHttpFailure) => never = unavailable) {
  return oauthJson(send, url, { method: "POST", headers, body }, 32 * 1024, reject);
}

async function exchangeLinearGrant(send: typeof fetch, config: Config, grant: Grant,
  expectedAccountId: string): Promise<ProviderTokens> {
  const token = await postJson(send, "https://api.linear.app/oauth/token", {
    "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json",
  }, new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...grant }).toString(),
  grant.grant_type === "refresh_token" ? rejectRenewal : unavailable);
  const scopes = Array.isArray(token.scope) ? token.scope : typeof token.scope === "string" ? token.scope.split(" ") : [];
  if (scopes.length !== 1 || scopes[0] !== "read" || !validToken(token.access_token) ||
      "error" in token || typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer" ||
      (token.refresh_token !== undefined && !validToken(token.refresh_token))) return unavailable();
  let expiresAt: number | undefined;
  if (token.expires_in !== undefined) {
    if (typeof token.expires_in !== "number" || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) return unavailable();
    expiresAt = Date.now() + token.expires_in * 1000;
    if (!Number.isSafeInteger(expiresAt)) return unavailable();
  }
  if (grant.grant_type === "refresh_token") {
    if (!token.refresh_token || token.refresh_token === grant.refresh_token || token.access_token === grant.refresh_token ||
        token.access_token === token.refresh_token || token.expires_in === undefined ||
        token.expires_in > maxRenewedAccessLifetimeSeconds) return unavailable();
  }
  // Bind the credential to the account the owner actually consented to import.
  const viewer = await postJson(send, "https://api.linear.app/graphql", {
    "Content-Type": "application/json", Accept: "application/json", Authorization: "Bearer " + token.access_token,
  }, JSON.stringify({ query: "query KlaxonLinearViewer { viewer { id } }" }));
  if ("errors" in viewer || !record(viewer.data) || !record(viewer.data.viewer) || viewer.data.viewer.id !== expectedAccountId) {
    return unavailable();
  }
  return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt };
}

export function exchangeLinearAuthorization(send: typeof fetch, config: Config, code: string, verifier: string,
  expectedAccountId: string): Promise<ProviderTokens> {
  return exchangeLinearGrant(send, config, {
    grant_type: "authorization_code", redirect_uri: config.redirectUri, code_verifier: verifier, code,
  }, expectedAccountId);
}

export async function renewLinearAuthorization(send: typeof fetch, config: Config, refreshToken: string,
  expectedAccountId: string): Promise<ProviderTokens> {
  if (!validToken(refreshToken)) return unavailable();
  return exchangeLinearGrant(send, config, { grant_type: "refresh_token", refresh_token: refreshToken }, expectedAccountId);
}
