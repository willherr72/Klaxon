import { makeFunctionReference, type HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { agentScopeNames } from "./agentScopes";
import { readBoundedJson } from "./agentHttp";
import { allowedRedirect, serverConfigFor, serverRoutes, type ServerConfig } from "./oauthServerConfig";
import { consentPage, errorPage, returnPage, signInPage, type ClientView } from "./oauthServerPages";
import {
  challengePattern, clientIdPattern, codePattern, cookie, digest, handlePattern, hasRepeats, newClientId, newCode,
  newGrantKey, newRefreshToken, randomToken, readForm, refreshPattern, requestedScopes, signAccessToken, single,
  verifierPattern,
} from "./oauthServerProtocol";

// HTTP endpoints of the built-in OAuth 2.1 authorization server. Every route
// answers 404 unless the server is configured for the request's origin.

type View = ClientView & { state?: string };
type TokenGrant = { ok: true; subject: string; clientId: string; grantKey: string; scopes: string[]; notAfter: number }
  | { ok: false; error: "invalid_grant" | "invalid_scope" };

const fn = {
  client: makeFunctionReference<"query", { clientId: string },
    { name: string; redirectUris: string[]; registeredAt: number } | null>("oauthServer:client"),
  register: makeFunctionReference<"mutation", { clientId: string; name: string; redirectUris: string[] },
    { createdAt: number } | { error: "invalid_redirect_uri" | "rate_limited" | "capacity" | "pairing_closed" }>("oauthServer:register"),
  begin: makeFunctionReference<"mutation", {
    handleHash: string; browserHash: string; clientId: string; redirectUri: string; codeChallenge: string;
    scopes: string[]; state?: string;
  }, { ok: true } | { ok: false; error: "invalid_client" | "busy" | "pairing_closed" }>("oauthServer:begin"),
  signIn: makeFunctionReference<"mutation", {
    handleHash: string; browserHash: string; nextHandleHash: string; username: string; password: string;
  }, { kind: "invalid" } | ({ kind: "ended" } & View) | ({ kind: "signin"; error: "credentials" | "throttled" } & View)
    | ({ kind: "consent"; workspaces: { publicId: string; name: string }[] } & View)>("oauthServer:signIn"),
  decide: makeFunctionReference<"mutation", {
    handleHash: string; browserHash: string; approve: boolean; workspacePublicId?: string; scopes: string[];
    codeHash: string; grantKey: string; credentialTokenHash: string;
  }, { kind: "invalid" } | { kind: "closed" }
    | { kind: "redirect"; redirectUri: string; state?: string; error?: "access_denied" }>("oauthServer:decide"),
  redeemCode: makeFunctionReference<"mutation", {
    codeHash: string; clientId: string; redirectUri: string; challenge: string; refreshHash: string;
  }, TokenGrant>("oauthServer:redeemCode"),
  refresh: makeFunctionReference<"mutation", { tokenHash: string; clientId: string; nextHash: string; scopes?: string[] },
    TokenGrant>("oauthServer:refresh"),
  revokeToken: makeFunctionReference<"mutation", { tokenHash: string; clientId: string }, null>("oauthServer:revokeToken"),
};

// One browser cookie per authorization request, so parallel tabs do not collide.
const cookiePrefix = "__Host-klaxon-oauth-";
const requestIdPattern = /^[A-Za-z0-9_-]{12}$/u;
const clearCookie = (requestId: string) => `${cookiePrefix}${requestId}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
const pairingHelp = "Open Klaxon Settings → Agent credentials, choose Open connection window, then start the connection from the app again.";
const noStore = { "cache-control": "no-store", pragma: "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...noStore, "content-type": "application/json; charset=utf-8", ...headers } });
}
const oauthError = (error: string, status = 400, description?: string) =>
  json(description ? { error, error_description: description } : { error }, status);
const notFound = () => json({ error: "not_found" }, 404);

function html(render: (context: { nonce: string }) => string, status = 200, formTarget?: string, headers: Record<string, string> = {}) {
  const nonce = randomToken(16);
  const formAction = ["'self'", ...(formTarget ? [formTarget] : [])].join(" ");
  return new Response(render({ nonce }), { status, headers: { ...noStore, ...headers,
    "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; ` +
      "base-uri 'none'; frame-ancestors 'none'" } });
}

const failurePage = (title: string, message: string, status = 400) =>
  html(context => errorPage(title, message, context), status);

// Only a registered, allowlisted redirect URI ever receives a redirect. RFC
// 9207: every authorization response carries `iss`.
function redirect(config: ServerConfig, redirectUri: string, params: Record<string, string | undefined>, status: 302 | 303,
  requestId?: string) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  url.searchParams.set("iss", config.issuer);
  const cookies: Record<string, string> = requestId ? { "set-cookie": clearCookie(requestId) } : {};
  // Google's relay (Gemini) redirects again; see returnPage.
  if (status === 303 && /\.googleusercontent\.com$/u.test(url.hostname)) {
    return html(context => returnPage(url.href, context), 200, undefined, cookies);
  }
  return new Response(null, { status, headers: { ...noStore, location: url.href, ...cookies } });
}

export function authorizationServerMetadata(config: ServerConfig) {
  const at = (path: string) => config.issuer + path;
  return {
    issuer: config.issuer,
    authorization_endpoint: at(serverRoutes.authorize),
    token_endpoint: at(serverRoutes.token),
    registration_endpoint: at(serverRoutes.register),
    revocation_endpoint: at(serverRoutes.revoke),
    jwks_uri: at(serverRoutes.jwks),
    scopes_supported: [...agentScopeNames, "offline_access"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://github.com/willherr72/Klaxon/blob/main/docs/api/README.md#mcp-and-optional-oauth",
  };
}

function sanitizeName(value: unknown) {
  if (typeof value !== "string") return "Unnamed app";
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/gu, "")
    .replace(/\s+/gu, " ").trim().slice(0, 80);
  return name || "Unnamed app";
}

const maxStateLength = 8192;

const register = httpAction(async (ctx, request) => {
  const config = await serverConfigFor(request);
  if (!config) return notFound();
  if (new URL(request.url).search) return oauthError("invalid_request");
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers.get("content-type") ?? "")) {
    return oauthError("invalid_client_metadata", 400, "Send application/json");
  }
  let body: unknown;
  try { body = await readBoundedJson(request, 8192); } catch { return oauthError("invalid_client_metadata"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return oauthError("invalid_client_metadata");
  const metadata = body as Record<string, unknown>;
  const requested = metadata.redirect_uris;
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > 16 || new Set(requested).size !== requested.length ||
      !requested.every(uri => typeof uri === "string")) {
    return oauthError("invalid_redirect_uri", 400, "Send between 1 and 16 distinct redirect URIs");
  }
  // Gemini registers six callbacks across Google's relay hosts and uses one. Only allowlisted callbacks are
  // registered (RFC 7591 3.2.1 lets the server change metadata) and the reply lists them; a client must use one.
  const uris = (requested as string[]).filter(uri => allowedRedirect(config, uri));
  if (!uris.length) return oauthError("invalid_redirect_uri", 400, "Register at least one allowlisted HTTPS callback");
  const grants = metadata.grant_types ?? ["authorization_code"];
  const responses = metadata.response_types ?? ["code"];
  if (!Array.isArray(grants) || !grants.includes("authorization_code") ||
      !grants.every(grant => grant === "authorization_code" || grant === "refresh_token") ||
      !Array.isArray(responses) || responses.length !== 1 || responses[0] !== "code" ||
      (metadata.token_endpoint_auth_method !== undefined && typeof metadata.token_endpoint_auth_method !== "string")) {
    return oauthError("invalid_client_metadata");
  }
  const clientId = newClientId();
  const name = sanitizeName(metadata.client_name);
  const result = await ctx.runMutation(fn.register, { clientId, name, redirectUris: uris });
  if ("error" in result) {
    if (result.error === "invalid_redirect_uri") return oauthError("invalid_redirect_uri");
    if (result.error === "pairing_closed") {
      return json({ error: "access_denied", error_description: "Registration is closed. " + pairingHelp }, 403);
    }
    return json({ error: "temporarily_unavailable" }, 429, { "retry-after": "3600" });
  }
  // Klaxon registers only public clients. A requested secret-based method is
  // replaced with "none" (RFC 7591 3.2.1); no client secret is ever issued.
  return json({
    client_id: clientId, client_id_issued_at: Math.floor(result.createdAt / 1000), client_name: name,
    redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    token_endpoint_auth_method: "none",
  }, 201);
});

const authorizePage = httpAction(async (ctx, request) => {
  const config = await serverConfigFor(request);
  if (!config) return notFound();
  const url = new URL(request.url);
  const params = url.searchParams;
  const clientId = single(params, "client_id");
  const redirectUri = single(params, "redirect_uri");
  // Until the client and its exact callback are verified, errors stay on this page.
  if (url.search.length > 4 * maxStateLength || !clientId || !clientIdPattern.test(clientId) || !redirectUri) {
    return failurePage("Invalid sign-in link", "This sign-in link is missing a valid app or return address.");
  }
  const owner = await ctx.runQuery(fn.client, { clientId });
  if (!owner || !owner.redirectUris.includes(redirectUri) || !allowedRedirect(config, redirectUri)) {
    return failurePage("Invalid sign-in link", "This app or its return address is not registered with Klaxon.");
  }
  const state = single(params, "state");
  const fail = (error: string, description: string) => redirect(config, redirectUri,
    { error, error_description: description, state: typeof state === "string" && validState(state) ? state : undefined }, 302);
  if (hasRepeats(params)) return fail("invalid_request", "Repeated parameter");
  if (state !== null && !validState(state!)) return fail("invalid_request", "Invalid state");
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only code is supported");
  const challenge = params.get("code_challenge");
  if (params.get("code_challenge_method") !== "S256" || !challenge || !challengePattern.test(challenge)) {
    return fail("invalid_request", "PKCE with S256 is required");
  }
  const resource = params.get("resource");
  if (resource !== null && resource !== config.resource) return fail("invalid_target", "Unknown resource");
  const prompt = params.get("prompt");
  if (prompt !== null && prompt.split(" ").includes("none")) return fail("login_required", "Sign-in is required");
  const scopes = requestedScopes(params.get("scope"));
  if ("error" in scopes) return fail("invalid_scope", "Unsupported scope");

  const handle = randomToken();
  const browser = randomToken();
  const requestId = randomToken(9);
  const opened = await ctx.runMutation(fn.begin, { handleHash: await digest(handle), browserHash: await digest(browser),
    clientId, redirectUri, codeChallenge: challenge, scopes: scopes.scopes, ...(state !== null ? { state: state! } : {}) });
  if (!opened.ok) {
    if (opened.error === "pairing_closed") return failurePage("Connection window closed", "Klaxon is not accepting new connections. " + pairingHelp, 403);
    return opened.error === "busy"
      ? failurePage("Try again shortly", "Too many sign-in requests are open for this app. Wait a few minutes and try again.", 429)
      : failurePage("Invalid sign-in link", "This app or its return address is not registered with Klaxon.");
  }
  return html(context => signInPage({ clientName: owner.name, registeredAt: owner.registeredAt, redirectUri,
    scopes: scopes.scopes, handle, request: requestId }, context), 200, new URL(redirectUri).origin, {
    "set-cookie": `${cookiePrefix}${requestId}=${browser}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`,
  });
});

// Gemini sends an opaque state of about 2,400 characters.
function validState(value: string) {
  return value.length > 0 && value.length <= maxStateLength && !/[\x00-\x1f\x7f]/u.test(value);
}

const authorizeSubmit = httpAction(async (ctx, request) => {
  const config = await serverConfigFor(request);
  if (!config) return notFound();
  // Same-origin form posts only. The pages use Referrer-Policy: no-referrer,
  // so browsers send `Origin: null` with their own form posts; Sec-Fetch-Site
  // still identifies them. The handle is single-use and bound to an HttpOnly
  // SameSite=Strict browser cookie set with the original page.
  const site = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");
  if ((site !== null && site !== "same-origin") || (origin !== null && origin !== config.issuer && origin !== "null") ||
      new URL(request.url).search) {
    return failurePage("Request blocked", "This form must be submitted from the Klaxon sign-in page.", 403);
  }
  const form = await readForm(request);
  const handle = form && single(form, "handle");
  const action = form && single(form, "action");
  const requestId = form && single(form, "request");
  if (!form || hasRepeats(form, ["scope"]) || !handle || !handlePattern.test(handle) ||
      !requestId || !requestIdPattern.test(requestId) ||
      (action !== "signin" && action !== "approve" && action !== "deny")) {
    return failurePage("Request blocked", "This sign-in form was incomplete. Start the connection again from the app.");
  }
  const browser = cookie(request, cookiePrefix + requestId);
  if (!browser || !handlePattern.test(browser)) {
    return failurePage("Sign-in expired", "This sign-in request expired, or your browser blocked its cookie.");
  }
  const handleHash = await digest(handle);
  const browserHash = await digest(browser);
  const expired = () => failurePage("Sign-in expired", "This sign-in request expired or was already used.");

  if (action === "signin") {
    const username = single(form, "username");
    const password = single(form, "password");
    const next = randomToken();
    const result = await ctx.runMutation(fn.signIn, { handleHash, browserHash, nextHandleHash: await digest(next),
      username: typeof username === "string" ? username : "", password: typeof password === "string" ? password : "" });
    if (result.kind === "invalid") return expired();
    if (result.kind === "ended") {
      return redirect(config, result.redirectUri, { error: "access_denied", error_description: "Too many sign-in attempts", state: result.state },
        303, requestId);
    }
    const formTarget = new URL(result.redirectUri).origin;
    if (result.kind === "signin") {
      return html(context => signInPage({ ...result, handle: next, request: requestId }, context),
        result.error === "throttled" ? 429 : 400, formTarget);
    }
    return html(context => consentPage({ ...result, handle: next, request: requestId }, context), 200, formTarget);
  }

  const code = newCode();
  const workspace = single(form, "workspace");
  const result = await ctx.runMutation(fn.decide, {
    handleHash, browserHash, approve: action === "approve", scopes: form.getAll("scope"),
    ...(typeof workspace === "string" ? { workspacePublicId: workspace } : {}),
    codeHash: await digest(code), grantKey: newGrantKey(), credentialTokenHash: randomHex(),
  });
  if (result.kind === "invalid") return failurePage("Approval not completed", "This approval request expired, was already used, or was not valid.");
  if (result.kind === "closed") return failurePage("Connection window closed", "Your connection window closed before you allowed access. " + pairingHelp, 403);
  return redirect(config, result.redirectUri, result.error
    ? { error: result.error, state: result.state }
    : { code, state: result.state }, 303, requestId);
});

// A placeholder credential digest with no bearer preimage: OAuth grants never
// accept a `klx_` token.
function randomHex() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The client ID of a public client: from the form, or from an HTTP Basic header that some clients (Gemini) send after
 * asking to register with a secret. Klaxon never issues a secret, so any password in the header is ignored; PKCE and
 * the single-use code bind the grant. Any other Authorization header, or a header naming another client, is refused.
 */
function publicClientId(request: Request, form: URLSearchParams) {
  const fromForm = form.get("client_id");
  const header = request.headers.get("authorization");
  if (header === null) return fromForm;
  const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/u.exec(header);
  if (!basic) return null;
  let decoded: string;
  try { decoded = atob(basic[1]); } catch { return null; }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  let fromHeader: string;
  try { fromHeader = decodeURIComponent(decoded.slice(0, colon).replace(/\+/gu, " ")); } catch { return null; }
  if (fromForm !== null && fromForm !== fromHeader) return null;
  return fromHeader;
}

const token = httpAction(async (ctx, request) => {
  const config = await serverConfigFor(request);
  if (!config) return notFound();
  if (new URL(request.url).search) return oauthError("invalid_request");
  const form = await readForm(request);
  if (!form) return oauthError("invalid_request");
  if (hasRepeats(form)) return oauthError("invalid_request", 400, "Repeated parameter");
  const clientId = publicClientId(request, form);
  if (!clientId || !clientIdPattern.test(clientId) || !await ctx.runQuery(fn.client, { clientId })) {
    return oauthError("invalid_client", 401);
  }
  const resource = form.get("resource");
  if (resource !== null && resource !== config.resource) return oauthError("invalid_target");
  const next = newRefreshToken();
  const nextHash = await digest(next);
  let grant: TokenGrant;
  const type = form.get("grant_type");
  if (type === "authorization_code") {
    const code = form.get("code");
    const verifier = form.get("code_verifier");
    const redirectUri = form.get("redirect_uri");
    if (!code || !codePattern.test(code) || !redirectUri) return oauthError("invalid_grant");
    if (!verifier || !verifierPattern.test(verifier)) return oauthError("invalid_grant", 400, "PKCE verifier required");
    grant = await ctx.runMutation(fn.redeemCode, { codeHash: await digest(code), clientId, redirectUri,
      challenge: await digest(verifier), refreshHash: nextHash });
  } else if (type === "refresh_token") {
    const previous = form.get("refresh_token");
    if (!previous || !refreshPattern.test(previous)) return oauthError("invalid_grant");
    const scope = form.get("scope");
    let scopes: string[] | undefined;
    // Asking again only for a refresh token keeps the granted permissions.
    if (scope !== null && scope !== "offline_access") {
      const parsed = requestedScopes(scope);
      if ("error" in parsed) return oauthError("invalid_scope");
      scopes = parsed.scopes;
    }
    grant = await ctx.runMutation(fn.refresh, { tokenHash: await digest(previous), clientId, nextHash, ...(scopes ? { scopes } : {}) });
  } else {
    return oauthError("unsupported_grant_type");
  }
  if (!grant.ok) return oauthError(grant.error);
  try {
    return json({ ...await signAccessToken(config, grant), refresh_token: next });
  } catch {
    return oauthError("server_error", 500);
  }
});

// RFC 7009. Revoking a refresh token ends the whole grant, including the
// agent credential behind its access tokens.
const revoke = httpAction(async (ctx, request) => {
  const config = await serverConfigFor(request);
  if (!config) return notFound();
  const form = await readForm(request);
  const value = form?.get("token");
  const clientId = form && publicClientId(request, form);
  if (!form || hasRepeats(form) || !value || !clientId) return oauthError("invalid_request");
  if (refreshPattern.test(value) && clientIdPattern.test(clientId)) {
    await ctx.runMutation(fn.revokeToken, { tokenHash: await digest(value), clientId });
  }
  return new Response(null, { status: 200, headers: noStore });
});

export function registerOAuthServer(http: HttpRouter) {
  http.route({ path: serverRoutes.metadata, method: "GET", handler: httpAction(async (_ctx, request) => {
    const config = await serverConfigFor(request);
    return config ? json(authorizationServerMetadata(config), 200, { "cache-control": "max-age=300" }) : notFound();
  }) });
  http.route({ path: serverRoutes.jwks, method: "GET", handler: httpAction(async (_ctx, request) => {
    const config = await serverConfigFor(request);
    return config ? json({ keys: config.publicKeys }, 200, { "cache-control": "max-age=300" }) : notFound();
  }) });
  http.route({ path: serverRoutes.register, method: "POST", handler: register });
  http.route({ path: serverRoutes.authorize, method: "GET", handler: authorizePage });
  http.route({ path: serverRoutes.authorize, method: "POST", handler: authorizeSubmit });
  http.route({ path: serverRoutes.token, method: "POST", handler: token });
  http.route({ path: serverRoutes.revoke, method: "POST", handler: revoke });
}
