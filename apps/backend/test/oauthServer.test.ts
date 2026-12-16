/// <reference types="vite/client" />
import { auth, Client, extractWWWAuthenticateParams, StreamableHTTPClientTransport,
  type OAuthClientInformationMixed, type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthTokens } from "@modelcontextprotocol/client";
import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { base64url, createLocalJWKSet, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { components } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { redirectRules, serverConfig } from "../convex/model/oauthServerConfig";
import { sha256 } from "../convex/model/operations";
import authSchema from "../node_modules/@convex-dev/auth/dist/component/schema.js";
import usernameSchema from "../node_modules/@convex-dev/auth/dist/components/username/schema.js";
import passwordSchema from "../node_modules/@convex-dev/auth/dist/components/password/schema.js";
import limiterSchema from "../node_modules/@convex-dev/rate-limiter/dist/component/schema.js";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", async original => ({
  ...await original<typeof import("@convex-dev/auth/server")>(),
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const origin = "https://some.convex.site";
const resource = origin + "/mcp";
const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
const password = "correct horse battery staple";
let signingJwk: Record<string, unknown>;
let previousJwk: Record<string, unknown>;
let foreignKey: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  const current = await generateKeyPair("RS256", { extractable: true });
  signingJwk = { ...await exportJWK(current.privateKey), kid: "current-key" };
  const previous = await generateKeyPair("RS256", { extractable: true });
  previousJwk = { ...await exportJWK(previous.privateKey), kid: "previous-key" };
  foreignKey = await generateKeyPair("RS256", { extractable: true });
});

beforeEach(() => {
  vi.stubEnv("CONVEX_SITE_URL", origin);
  vi.stubEnv("KLAXON_OAUTH_SIGNING_JWK", JSON.stringify(signingJwk));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function backend() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/oauthServer.ts": () => import("../convex/oauthServer"),
    "../convex/auth.ts": () => import("../convex/auth"),
    "../convex/agentCredentials.ts": () => import("../convex/agentCredentials"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/agentTaskActions.ts": () => import("../convex/agentTaskActions"),
    "../convex/agentHistory.ts": () => import("../convex/agentHistory"),
    "../convex/agentReferences.ts": () => import("../convex/agentReferences"),
    "../convex/agentPlanningContext.ts": () => import("../convex/agentPlanningContext"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/outlookSync.ts": () => import("../convex/outlookSync"),
  } });
  t.registerComponent("auth", authSchema, import.meta.glob("../node_modules/@convex-dev/auth/dist/component/**/*.js"));
  t.registerComponent("authUsername", usernameSchema,
    import.meta.glob("../node_modules/@convex-dev/auth/dist/components/username/**/*.js"));
  t.registerComponent("authPassword", passwordSchema,
    import.meta.glob("../node_modules/@convex-dev/auth/dist/components/password/**/*.js"));
  t.registerComponent("authPassword/rateLimiter", limiterSchema,
    import.meta.glob("../node_modules/@convex-dev/rate-limiter/dist/component/**/*.js"));
  return t;
}
type Backend = ReturnType<typeof backend>;

// An owner with a password, two owned workspaces and a planner seat elsewhere.
async function seed(t: Backend, username = "owner") {
  return t.run(async ctx => {
    const { db } = ctx;
    const userId = await db.insert("users", {});
    await ctx.runMutation(components.authUsername.public.setUsername, { userId, username });
    await ctx.runMutation(components.authPassword.public._internal_dangerous_setPassword,
      { userId, password, minimumLength: 8 });
    const workspace = async (publicId: string, name: string, ownerId: Id<"users">) => {
      const id = await db.insert("workspaces", { ownerId, name, publicId, ...recordVersion });
      await db.insert("memberships", { workspaceId: id, userId: ownerId, role: "owner", publicId: publicId + "-owner", ...recordVersion });
      return id;
    };
    const workspaceId = await workspace(username + "-planner", "Planner", userId);
    await workspace(username + "-side", "Side project", userId);
    const strangerId = await db.insert("users", {});
    const foreign = await workspace(username + "-foreign", "Someone else", strangerId);
    await db.insert("memberships", { workspaceId: foreign, userId, role: "planner", publicId: username + "-seat", ...recordVersion });
    await db.insert("tasks", taskRecord(workspaceId, "sample-task", { title: "Review sample" }));
    return { userId, workspaceId };
  });
}

const json = (body: unknown): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const form = (values: Record<string, string | string[]>, headers: Record<string, string> = {}): RequestInit => {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) for (const item of [value].flat()) body.append(key, item);
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body };
};

// Opens a pairing window for every user, as Settings → Connect Dot would.
async function armAll(t: Backend) {
  await t.run(async ({ db }) => {
    const users = await db.query("users").collect();
    const ids = users.length ? users.map(user => user._id) : [await db.insert("users", {})];
    for (const userId of ids) {
      const row = await db.query("oauthPairings").withIndex("by_user", q => q.eq("userId", userId)).first();
      if (row) await db.patch(row._id, { armedUntil: Date.now() + 600_000 });
      else await db.insert("oauthPairings", { userId, armedUntil: Date.now() + 600_000 });
    }
  });
}

async function registerClient(t: Backend, overrides: Record<string, unknown> = {}) {
  await armAll(t);
  const response = await t.fetch("/oauth/register", json({ client_name: "ChatGPT", redirect_uris: [callback],
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], ...overrides }));
  expect(response.status).toBe(201);
  return (await response.json()).client_id as string;
}

function pkce() {
  const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    .then(hash => ({ verifier, challenge: base64url.encode(new Uint8Array(hash)) }));
}

function authorizePath(clientId: string, challenge: string, overrides: Record<string, string | null> = {}) {
  const params: Record<string, string | null> = { client_id: clientId, redirect_uri: callback, response_type: "code",
    scope: "tasks:read tasks:write offline_access", state: "opaque-state", code_challenge: challenge,
    code_challenge_method: "S256", resource, ...overrides };
  return "/oauth/authorize?" + new URLSearchParams(Object.entries(params).filter(([, value]) => value !== null) as [string, string][]);
}

const handleIn = (body: string) => /name="handle" value="([A-Za-z0-9_-]{43})"/u.exec(body)?.[1];

type Browser = { cookie: string; secret: string; request: string };

async function openPage(t: Backend, path: string, arm = true) {
  if (arm) await armAll(t);
  const response = await t.fetch(path);
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  const cookie = /(__Host-klaxon-oauth-([A-Za-z0-9_-]{12}))=([A-Za-z0-9_-]{43});/u.exec(response.headers.get("set-cookie") ?? "");
  const body = await response.text();
  const handle = handleIn(body);
  expect(cookie && handle).toBeTruthy();
  expect(body).toContain(`name="request" value="${cookie![2]}"`);
  const browser: Browser = { cookie: cookie![1] + "=" + cookie![3], secret: cookie![3], request: cookie![2] };
  return { response, body, browser, handle: handle! };
}

function submit(t: Backend, browser: Browser, values: Record<string, string | string[]>, headers: Record<string, string> = {}) {
  return t.fetch("/oauth/authorize", form({ request: browser.request, ...values }, {
    cookie: browser.cookie, origin, "sec-fetch-site": "same-origin", ...headers,
  }));
}

async function signIn(t: Backend, path: string, username = "owner") {
  const page = await openPage(t, path);
  const reply = await submit(t, page.browser, { handle: page.handle, action: "signin", username, password });
  expect(reply.status).toBe(200);
  const body = await reply.text();
  return { browser: page.browser, handle: handleIn(body)!, body };
}

async function approve(t: Backend, clientId: string, challenge: string,
  { scopes = ["tasks:read", "tasks:write"], username = "owner", workspace = "" }:
    { scopes?: string[]; username?: string; workspace?: string } = {}) {
  workspace ||= username + "-planner";
  const consent = await signIn(t, authorizePath(clientId, challenge), username);
  const reply = await submit(t, consent.browser, { handle: consent.handle, action: "approve", workspace, scope: scopes });
  expect(reply.status).toBe(303);
  const location = new URL(reply.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(callback);
  expect(location.searchParams.get("iss")).toBe(origin);
  return location.searchParams.get("code")!;
}

function exchange(t: Backend, fields: Record<string, string>) {
  return t.fetch("/oauth/token", form({ grant_type: "authorization_code", redirect_uri: callback, resource, ...fields }));
}

function refresh(t: Backend, clientId: string, token: string, extra: Record<string, string> = {}) {
  return t.fetch("/oauth/token", form({ grant_type: "refresh_token", client_id: clientId, refresh_token: token, resource, ...extra }));
}

type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string; token_type: string };

async function connect(t: Backend, options: Parameters<typeof approve>[3] = {}) {
  const clientId = await registerClient(t);
  const { verifier, challenge } = await pkce();
  const code = await approve(t, clientId, challenge, options);
  const response = await exchange(t, { client_id: clientId, code, code_verifier: verifier });
  expect(response.status).toBe(200);
  return { clientId, verifier, challenge, code, tokens: await response.json() as Tokens };
}

function mcp(t: Backend, bearer: string | undefined, method: string, params: Record<string, unknown> = {}) {
  return t.fetch("/mcp", { method: "POST", headers: {
    accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25",
    ...(bearer ? { authorization: "Bearer " + bearer } : {}),
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}

async function rpc(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.text();
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").find(line => line.startsWith("data: "))!.slice(6) : body;
  return JSON.parse(data) as { result: { tools: { name: string }[]; structuredContent: Record<string, unknown>; isError?: boolean } };
}

const tableCount = (t: Backend, table: "oauthRequests" | "oauthCodes" | "oauthRefreshTokens" | "oauthGrants" | "oauthClients") =>
  t.run(async ({ db }) => (await db.query(table).collect()).length);

test("an unconfigured or misconfigured server publishes nothing and leaves the MCP challenge unchanged", async () => {
  const t = backend();
  const paths = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-protected-resource", "/oauth/jwks", "/oauth/authorize?client_id=x"];
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 1024,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  for (const value of [undefined, "not json", JSON.stringify({ ...signingJwk, kid: undefined }),
    JSON.stringify({ ...await exportJWK(publicKey), kid: "public-only" }),
    JSON.stringify({ ...await exportJWK(privateKey), kid: "short" })]) {
    vi.stubEnv("KLAXON_OAUTH_SIGNING_JWK", value);
    for (const path of paths) expect((await t.fetch(path)).status).toBe(404);
    for (const path of ["/oauth/register", "/oauth/authorize", "/oauth/token", "/oauth/revoke"]) {
      expect((await t.fetch(path, form({}))).status).toBe(404);
    }
    const challenge = await mcp(t, undefined, "tools/list");
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe("Bearer");
  }
  vi.stubEnv("KLAXON_OAUTH_SIGNING_JWK", JSON.stringify(signingJwk));
  vi.stubEnv("KLAXON_OAUTH_PREVIOUS_JWK", "{\"kty\":\"RSA\"}");
  expect((await t.fetch("/oauth/jwks")).status).toBe(404);
  vi.stubEnv("KLAXON_OAUTH_PREVIOUS_JWK", "");
  vi.stubEnv("KLAXON_OAUTH_REDIRECT_URIS", "http://insecure.example/callback");
  expect((await t.fetch("/oauth/jwks")).status).toBe(404);
  vi.stubEnv("KLAXON_OAUTH_REDIRECT_URIS", "");
  vi.stubEnv("CONVEX_SITE_URL", "https://another.convex.site");
  expect((await t.fetch("/oauth/jwks")).status).toBe(404);
  expect(await tableCount(t, "oauthClients")).toBe(0);
});

test("discovery documents match the MCP challenge and describe a PKCE-only public-client server", async () => {
  const t = backend();
  vi.stubEnv("KLAXON_OAUTH_PREVIOUS_JWK", JSON.stringify(previousJwk));
  const challenge = await mcp(t, undefined, "tools/list");
  expect(challenge.status).toBe(401);
  const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
  expect(resourceMetadataUrl?.href).toBe(origin + "/.well-known/oauth-protected-resource/mcp");
  const metadata = await (await t.fetch(resourceMetadataUrl!.pathname)).json();
  expect(metadata).toEqual({ resource, authorization_servers: [origin], scopes_supported: expect.arrayContaining(["tasks:read", "tasks:write"]),
    bearer_methods_supported: ["header"], resource_name: "Klaxon" });
  expect(await (await t.fetch("/.well-known/oauth-protected-resource")).json()).toEqual(metadata);
  const server = await (await t.fetch("/.well-known/oauth-authorization-server")).json();
  expect(server).toMatchObject({
    issuer: metadata.authorization_servers[0], authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/oauth/token", registration_endpoint: origin + "/oauth/register",
    revocation_endpoint: origin + "/oauth/revoke", jwks_uri: origin + "/oauth/jwks",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  });
  expect(server.scopes_supported).toEqual(expect.arrayContaining(metadata.scopes_supported));
  const jwks = await (await t.fetch("/oauth/jwks")).json();
  expect(jwks.keys.map((key: { kid: string }) => key.kid)).toEqual(["current-key", "previous-key"]);
  for (const key of jwks.keys) expect(Object.keys(key).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
});

test("registration accepts only public clients with allowlisted HTTPS callbacks", async () => {
  const t = backend();
  await armAll(t);
  const reply = await t.fetch("/oauth/register", json({ client_name: "Dot‮\u0007 helper", token_endpoint_auth_method: "client_secret_basic",
    redirect_uris: [callback, "https://chatgpt.com/connector/oauth/abc_123-XYZ"] }));
  expect(reply.status).toBe(201);
  const client = await reply.json();
  expect(client).toMatchObject({ client_name: "Dot helper", token_endpoint_auth_method: "none", response_types: ["code"] });
  expect(client).not.toHaveProperty("client_secret");
  expect(client.client_id).toMatch(/^kxc_[A-Za-z0-9_-]{22}$/u);
  for (const uri of ["http://chatgpt.com/connector_platform_oauth_redirect", callback + "#fragment", callback + "?x=1",
    "https://evil.example/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/a/b",
    "https://chatgpt.com/connector/oauth/", "https://user@chatgpt.com/connector_platform_oauth_redirect",
    "https://chatgpt.com:8443/connector_platform_oauth_redirect", "https://chatgpt.com/other"]) {
    const rejected = await t.fetch("/oauth/register", json({ redirect_uris: [uri] }));
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toBe("invalid_redirect_uri");
  }
  for (const body of [{}, { redirect_uris: [] }, { redirect_uris: [callback], grant_types: ["client_credentials"] },
    { redirect_uris: [callback], response_types: ["token"] }]) {
    expect((await t.fetch("/oauth/register", json(body))).status).toBe(400);
  }
  expect((await t.fetch("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status).toBe(400);
  // An operator list replaces the defaults.
  vi.stubEnv("KLAXON_OAUTH_REDIRECT_URIS", "https://agent.example.org/callback https://agent.example.org/cb/*");
  expect((await t.fetch("/oauth/register", json({ redirect_uris: [callback] }))).status).toBe(400);
  expect((await t.fetch("/oauth/register", json({ redirect_uris: ["https://agent.example.org/cb/one"] }))).status).toBe(201);
  expect(redirectRules("https://a.example/x/*,https://b.example/y")).toHaveLength(2);
  expect(redirectRules("https://a.example/x*")).toBeUndefined();
});

test("registration is rate-limited", async () => {
  const t = backend();
  for (let index = 0; index < 20; index++) await registerClient(t);
  const limited = await t.fetch("/oauth/register", json({ redirect_uris: [callback] }));
  expect(limited.status).toBe(429);
  expect(await tableCount(t, "oauthClients")).toBe(20);
});

test("a client asking for every permission sees direct deadline changes unticked, and gets them only if the owner ticks it", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  for (const ticked of [false, true]) {
    const { verifier, challenge } = await pkce();
    const consent = await signIn(t, authorizePath(clientId, challenge, { scope: null }));
    expect(consent.body).toContain('name="scope" value="tasks:write" checked>');
    expect(consent.body).toContain('name="scope" value="deadlines:write">');
    // The browser sends the boxes that are ticked: the defaults, plus deadlines:write only when the owner ticks it.
    const scope = ["tasks:read", "tasks:write", ...(ticked ? ["deadlines:write"] : [])];
    const reply = await submit(t, consent.browser, { handle: consent.handle, action: "approve", workspace: "owner-planner", scope });
    expect(reply.status).toBe(303);
    const code = new URL(reply.headers.get("location")!).searchParams.get("code")!;
    const tokens = await (await exchange(t, { client_id: clientId, code, code_verifier: verifier })).json() as Tokens;
    expect(tokens.scope.split(" ").includes("deadlines:write")).toBe(ticked);
    const tools = (await rpc(await mcp(t, tokens.access_token, "tools/list"))).result.tools.map(tool => tool.name);
    expect(tools.includes("set_deadlines")).toBe(ticked);
    expect(tools).toContain("propose_deadline_changes");
  }
});

test("the full flow signs the owner in, issues a scoped grant, serves MCP and rotates refresh tokens", async () => {
  const t = backend();
  const { userId, workspaceId } = await seed(t);
  const clientId = await registerClient(t);
  const { verifier, challenge } = await pkce();

  const page = await openPage(t, authorizePath(clientId, challenge));
  const csp = page.response.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("form-action 'self' https://chatgpt.com");
  expect(page.response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.response.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict/u);
  expect(page.body).toContain("ChatGPT");
  expect(page.body).toContain("<code>chatgpt.com</code>");
  expect(page.body).toContain("Create, edit, complete, reschedule, archive and restore tasks");
  expect(page.body).not.toMatch(/<script|https?:\/\/(?!chatgpt)/u);

  const consent = await submit(t, page.browser, { handle: page.handle, action: "signin", username: "owner", password });
  expect(consent.status).toBe(200);
  const consentBody = await consent.text();
  expect(consentBody).toContain('value="owner-planner"');
  expect(consentBody).toContain('value="owner-side"');
  expect(consentBody).not.toContain("owner-foreign");

  const next = handleIn(consentBody)!;
  expect(next === page.handle).toBe(false);

  const approved = await submit(t, page.browser, { handle: next, action: "approve", workspace: "owner-planner",
    scope: ["tasks:read", "tasks:write"] });
  expect(approved.status).toBe(303);
  expect(approved.headers.get("referrer-policy")).toBe("no-referrer");
  const location = new URL(approved.headers.get("location")!);
  expect(location.searchParams.get("state")).toBe("opaque-state");
  expect(location.searchParams.get("iss")).toBe(origin);
  const code = location.searchParams.get("code")!;
  expect(code).toMatch(/^kxa_/u);

  const issued = await exchange(t, { client_id: clientId, code, code_verifier: verifier });
  expect(issued.status).toBe(200);
  expect(issued.headers.get("cache-control")).toBe("no-store");
  const tokens = await issued.json() as Tokens;
  expect(tokens).toMatchObject({ token_type: "Bearer", scope: "tasks:read tasks:write", expires_in: 3600 });
  const keys = createLocalJWKSet(await (await t.fetch("/oauth/jwks")).json());
  const { payload, protectedHeader } = await jwtVerify(tokens.access_token, keys, { issuer: origin, audience: resource, typ: "at+jwt" });
  expect(protectedHeader).toMatchObject({ alg: "RS256", typ: "at+jwt", kid: "current-key" });
  expect(payload).toMatchObject({ client_id: clientId, scope: "tasks:read tasks:write" });
  expect(payload.sub).toMatch(/^kxu_/u);
  expect(payload.sub).not.toContain(userId);
  expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(3600);
  expect(typeof payload.jti).toBe("string");

  const grant = await t.run(async ({ db }) => (await db.query("oauthGrants").collect())[0]);
  const credential = await t.run(({ db }) => db.get("agentCredentials", grant.credentialId));
  expect(grant).toMatchObject({ issuer: origin, subject: payload.sub, clientId, workspaceId, userId });
  expect(credential).toMatchObject({ workspaceId, userId, scopes: ["tasks:read", "tasks:write"], label: "ChatGPT (OAuth sign-in)",
    oauthPrincipal: { issuer: origin, subject: payload.sub, clientId } });
  expect(credential!.expiresAt - Date.now()).toBeGreaterThan(180 * 86_400_000);
  // Only digests are stored.
  const stored = JSON.stringify(await t.run(async ({ db }) => [await db.query("oauthCodes").collect(),
    await db.query("oauthRefreshTokens").collect(), await db.query("oauthRequests").collect()]));
  for (const secret of [code, tokens.refresh_token, page.handle, page.browser.secret, verifier]) expect(stored).not.toContain(secret);

  const tools = await rpc(await mcp(t, tokens.access_token, "tools/list"));
  expect(tools.result.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["list_tasks", "get_task", "create_task", "update_task"]));
  expect(tools.result.tools.map(tool => tool.name)).not.toContain("get_planning_context");
  const read = await rpc(await mcp(t, tokens.access_token, "tools/call", { name: "get_task", arguments: { publicId: "sample-task" } }));
  expect(read.result.structuredContent.title).toBe("Review sample");
  const write = await rpc(await mcp(t, tokens.access_token, "tools/call", { name: "create_task", arguments: {
    publicId: "dot-task", operationId: crypto.randomUUID(), reason: "Synthetic OAuth check", task: { title: "From Dot", status: "ready" } } }));
  expect(write.result.isError).toBe(false);
  expect(await t.run(async ({ db }) => (await db.query("tasks").collect()).map(row => row.title))).toContain("From Dot");

  // Settings shows the grant with its client and last use.
  const owner = t.withIdentity({ subject: userId });
  const listed = await owner.query(anyApi.agentCredentials.list, { workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(listed.page[0]).toMatchObject({ oauthGrant: { clientName: "ChatGPT", redirectHost: "chatgpt.com" } });
  expect(listed.page[0].lastUsedAt).toBeGreaterThan(0);

  // Refresh rotates; the old token's reuse revokes the whole grant.
  const rotatedReply = await refresh(t, clientId, tokens.refresh_token);
  expect(rotatedReply.status).toBe(200);
  const rotated = await rotatedReply.json() as Tokens;
  expect(rotated.refresh_token === tokens.refresh_token).toBe(false);
  const narrowed = await refresh(t, clientId, rotated.refresh_token, { scope: "tasks:read" });
  const third = await narrowed.json() as Tokens;
  expect(third.scope).toBe("tasks:read");
  expect((await rpc(await mcp(t, third.access_token, "tools/list"))).result.tools.map(tool => tool.name)).not.toContain("create_task");
  expect((await refresh(t, clientId, third.refresh_token, { scope: "tasks:read planning:read" })).status).toBe(400);
  // A refresh can never add the owner-chosen deadline permission to a grant that lacks it.
  expect((await refresh(t, clientId, third.refresh_token, { scope: "tasks:read deadlines:write" })).status).toBe(400);
  const reuse = await refresh(t, clientId, tokens.refresh_token);
  expect(reuse.status).toBe(400);
  expect(await reuse.json()).toEqual({ error: "invalid_grant" });
  expect((await refresh(t, clientId, third.refresh_token)).status).toBe(400);
  expect((await mcp(t, third.access_token, "tools/list")).status).toBe(401);
  expect(await t.run(({ db }) => db.get("agentCredentials", grant.credentialId)).then(row => row?.revokedAt)).toBeGreaterThan(0);
  expect(await tableCount(t, "oauthRefreshTokens")).toBe(0);
});

test("revoking the credential in Settings denies the next MCP call and refresh", async () => {
  const t = backend();
  const { userId, workspaceId } = await seed(t);
  const { clientId, tokens } = await connect(t);
  expect((await mcp(t, tokens.access_token, "tools/list")).status).toBe(200);
  const credential = await t.run(async ({ db }) => (await db.query("agentCredentials").collect())[0]);
  await t.withIdentity({ subject: userId }).mutation(anyApi.agentCredentials.revoke, { workspaceId, publicId: credential.publicId });
  const denied = await mcp(t, tokens.access_token, "tools/list");
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
  expect((await refresh(t, clientId, tokens.refresh_token)).status).toBe(400);

  // Approving again issues a fresh credential; tokens from the old approval stay dead.
  const again = await connect(t);
  expect((await mcp(t, again.tokens.access_token, "tools/list")).status).toBe(200);
  expect((await mcp(t, tokens.access_token, "tools/list")).status).toBe(401);
});

test("re-approval supersedes earlier tokens and RFC 7009 revocation ends the grant", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  const first = await pkce();
  const firstCode = await approve(t, clientId, first.challenge);
  const firstTokens = await (await exchange(t, { client_id: clientId, code: firstCode, code_verifier: first.verifier })).json() as Tokens;
  const second = await pkce();
  const secondCode = await approve(t, clientId, second.challenge, { scopes: ["tasks:read"], workspace: "owner-side" });
  const secondTokens = await (await exchange(t, { client_id: clientId, code: secondCode, code_verifier: second.verifier })).json() as Tokens;
  expect((await mcp(t, firstTokens.access_token, "tools/list")).status).toBe(401);
  expect((await refresh(t, clientId, firstTokens.refresh_token)).status).toBe(400);
  expect((await mcp(t, secondTokens.access_token, "tools/list")).status).toBe(200);
  const credentials = await t.run(({ db }) => db.query("agentCredentials").collect());
  expect(credentials.map(row => [row.scopes, row.revokedAt !== undefined])).toEqual([[["tasks:read", "tasks:write"], true], [["tasks:read"], false]]);
  expect((await t.fetch("/oauth/revoke", form({ client_id: clientId, token: secondTokens.refresh_token }))).status).toBe(200);
  expect((await mcp(t, secondTokens.access_token, "tools/list")).status).toBe(401);
  expect((await refresh(t, clientId, secondTokens.refresh_token)).status).toBe(400);
});

test("the token endpoint enforces PKCE, the exact callback, single use and a 60-second code lifetime", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  const otherClient = await registerClient(t);
  const { verifier, challenge } = await pkce();
  const wrong = (await pkce()).verifier;
  // The password provider refills one verification a minute.
  vi.useFakeTimers({ toFake: ["Date"] });
  const fresh = () => {
    vi.setSystemTime(Date.now() + 61_000);
    return approve(t, clientId, challenge);
  };
  expect((await exchange(t, { client_id: clientId, code: await fresh(), code_verifier: "" })).status).toBe(400);

  for (const fields of [{ code_verifier: wrong }, { redirect_uri: callback + "x" }, { client_id: otherClient }] as Record<string, string>[]) {
    const code = await fresh();
    const reply = await exchange(t, { client_id: clientId, code, code_verifier: verifier, ...fields });
    expect(reply.status).toBe(400);
    // A failed redemption consumes the code.
    expect((await exchange(t, { client_id: clientId, code, code_verifier: verifier })).status).toBe(400);
  }
  expect((await exchange(t, { client_id: "kxc_" + "a".repeat(22), code: await fresh(), code_verifier: verifier })).status).toBe(401);
  // A public client may name itself in a Basic header (any password is ignored), but not as another client or by Bearer.
  const withHeader = async (authorization: string, fields: Record<string, string> = { client_id: clientId }) =>
    (await t.fetch("/oauth/token", { ...form({ grant_type: "authorization_code", code: await fresh(),
      code_verifier: verifier, redirect_uri: callback, ...fields }), headers: { "content-type": "application/x-www-form-urlencoded",
      authorization } })).status;
  expect(await withHeader("Bearer " + clientId)).toBe(401);
  expect(await withHeader("Basic " + btoa(otherClient + ":"))).toBe(401);
  expect(await withHeader("Basic " + btoa(clientId))).toBe(401);
  expect(await withHeader("Basic " + btoa("kxc_" + "a".repeat(22) + ":"), {})).toBe(401);
  expect(await withHeader("Basic " + btoa(clientId + ":"))).toBe(200);
  expect(await withHeader("Basic " + btoa(clientId + ":unused-secret"), {})).toBe(200);
  expect((await exchange(t, { client_id: clientId, code: await fresh(), code_verifier: verifier, resource: origin + "/other" })).status).toBe(400);

  // Replay of a redeemed code revokes the grant it produced.
  const code = await fresh();
  const tokens = await (await exchange(t, { client_id: clientId, code, code_verifier: verifier })).json() as Tokens;
  expect((await mcp(t, tokens.access_token, "tools/list")).status).toBe(200);
  expect((await exchange(t, { client_id: clientId, code, code_verifier: verifier })).status).toBe(400);
  expect((await mcp(t, tokens.access_token, "tools/list")).status).toBe(401);
  expect((await refresh(t, clientId, tokens.refresh_token)).status).toBe(400);

  const late = await fresh();
  vi.setSystemTime(Date.now() + 61_000);
  expect((await exchange(t, { client_id: clientId, code: late, code_verifier: verifier })).status).toBe(400);
  expect((await t.fetch("/oauth/token", form({ grant_type: "password", client_id: clientId }))).status).toBe(400);
});

test("authorization requests without S256 PKCE or with bad parameters never reach sign-in", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  const { challenge } = await pkce();
  const redirected = async (overrides: Record<string, string | null>, error: string) => {
    const reply = await t.fetch(authorizePath(clientId, challenge, overrides));
    expect(reply.status).toBe(302);
    const location = new URL(reply.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(callback);
    expect(location.searchParams.get("error")).toBe(error);
    expect(location.searchParams.get("iss")).toBe(origin);
  };
  await redirected({ code_challenge: null, code_challenge_method: null }, "invalid_request");
  await redirected({ code_challenge_method: "plain" }, "invalid_request");
  await redirected({ code_challenge_method: null }, "invalid_request");
  await redirected({ code_challenge: "short" }, "invalid_request");
  await redirected({ response_type: "token" }, "unsupported_response_type");
  await redirected({ scope: "tasks:read admin" }, "invalid_scope");
  await redirected({ resource: "https://elsewhere.example/mcp" }, "invalid_target");
  await redirected({ prompt: "none" }, "login_required");
  const repeated = await t.fetch(authorizePath(clientId, challenge) + "&scope=tasks:read");
  expect(new URL(repeated.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

  // An unknown client or unregistered callback gets an error page and no redirect.
  for (const overrides of [{ redirect_uri: "https://chatgpt.com/connector/oauth/other" }, { redirect_uri: "https://evil.example/cb" },
    { client_id: "kxc_" + "b".repeat(22) }, { redirect_uri: null }, { client_id: "unknown" }] as Record<string, string | null>[]) {
    const reply = await t.fetch(authorizePath(clientId, challenge, overrides));
    expect(reply.status).toBe(400);
    expect(reply.headers.get("location")).toBeNull();
    expect(await reply.text()).toContain("Invalid sign-in link");
  }
  expect(await tableCount(t, "oauthRequests")).toBe(0);
});

test("wrong passwords are throttled per request, per username and per client without saying which part failed", async () => {
  const t = backend();
  await seed(t);
  await seed(t, "second");
  const clientId = await registerClient(t);
  const { challenge } = await pkce();
  let page = await openPage(t, authorizePath(clientId, challenge));
  let handle = page.handle;
  const attempt = async (username: string, secret: string) => {
    const reply = await submit(t, page.browser, { handle, action: "signin", username, password: secret });
    const body = reply.status === 303 ? "" : await reply.text();
    handle = handleIn(body) ?? handle;
    return { status: reply.status, body, location: reply.headers.get("location") };
  };
  const unknown = await attempt("nobody", password);
  const wrong = await attempt("owner", "wrong password value");
  expect([unknown.status, wrong.status]).toEqual([400, 400]);
  expect(unknown.body.match(/role="alert">([^<]+)/u)?.[1]).toBe(wrong.body.match(/role="alert">([^<]+)/u)?.[1]);
  await attempt("owner", "wrong password value");
  await attempt("owner", "wrong password value");
  // The fifth failure on one request ends it with access_denied at the registered callback.
  const ended = await attempt("owner", "wrong password value");
  expect(ended.status).toBe(303);
  expect(new URL(ended.location!).searchParams.get("error")).toBe("access_denied");
  // The provider's per-account bucket is now empty. Its refusal of even the
  // right password reads exactly like a wrong password, so it cannot reveal
  // that the account exists.
  page = await openPage(t, authorizePath(clientId, challenge));
  handle = page.handle;
  expect((await attempt("owner", "wrong password value")).status).toBe(400);
  const limited = await attempt("owner", password);
  expect(limited.status).toBe(400);
  expect(limited.body.match(/role="alert">([^<]+)/u)?.[1]).toBe(wrong.body.match(/role="alert">([^<]+)/u)?.[1]);

  // Klaxon's own per-username budget applies before the password is checked.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 16 * 60_000);
  page = await openPage(t, authorizePath(clientId, challenge));
  handle = page.handle;
  for (let tries = 0; tries < 4; tries++) await attempt("second", "wrong password value");
  for (let round = 0; round < 2; round++) {
    vi.setSystemTime(Date.now() + 5 * 60_000);
    page = await openPage(t, authorizePath(clientId, challenge));
    handle = page.handle;
    for (let tries = 0; tries < 3; tries++) await attempt("second", "wrong password value");
  }
  vi.setSystemTime(Date.now() + 2 * 60_000);
  page = await openPage(t, authorizePath(clientId, challenge));
  handle = page.handle;
  expect((await attempt("second", password)).status).toBe(429);

  // A client's budget covers every username tried through it.
  vi.setSystemTime(Date.now() + 16 * 60_000);
  await t.run(async ({ db }) => {
    const key = "signin-client:" + clientId;
    for (const row of await db.query("oauthThrottles").withIndex("by_key", q => q.eq("key", key)).collect()) await db.delete(row._id);
    await db.insert("oauthThrottles", { key, count: 30, resetsAt: Date.now() + 60_000 });
  });
  page = await openPage(t, authorizePath(clientId, challenge));
  handle = page.handle;
  expect((await attempt("owner", password)).status).toBe(429);
  expect(await tableCount(t, "oauthGrants")).toBe(0);
});

test("the sign-in form requires its single-use handle, browser cookie and same-origin submission", async () => {
  const t = backend();
  await seed(t);
  vi.useFakeTimers({ toFake: ["Date"] });
  const tick = () => vi.setSystemTime(Date.now() + 61_000);
  const clientId = await registerClient(t);
  const { challenge } = await pkce();
  const page = await openPage(t, authorizePath(clientId, challenge));
  const fields = { handle: page.handle, action: "signin", username: "owner", password };
  expect((await submit(t, page.browser, fields, { origin: "https://evil.example" })).status).toBe(403);
  expect((await submit(t, page.browser, fields, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  const forged = base64url.encode(new Uint8Array(32));
  expect((await submit(t, { ...page.browser, cookie: page.browser.cookie.replace(/=.*/u, "=" + forged) }, fields)).status).toBe(400);
  expect((await t.fetch("/oauth/authorize", form({ ...fields, request: page.browser.request }, { origin }))).status).toBe(400);
  expect((await submit(t, page.browser, { ...fields, handle: base64url.encode(new Uint8Array(32)) })).status).toBe(400);
  // Browsers send `Origin: null` under the page's no-referrer policy.
  const consent = await submit(t, page.browser, fields, { origin: "null" });
  expect(consent.status).toBe(200);
  const next = handleIn(await consent.text())!;
  // The consumed sign-in handle cannot be replayed.
  expect((await submit(t, page.browser, fields)).status).toBe(400);
  // Scope escalation or a workspace the owner does not manage ends without a code.
  for (const tampered of [{ scope: ["tasks:read", "planning:apply"] }, { scope: ["admin"] }, { scope: [] as string[] }]) {
    tick();
    const fresh = await signIn(t, authorizePath(clientId, challenge));
    const reply = await submit(t, fresh.browser, { handle: fresh.handle, action: "approve", workspace: "owner-planner", ...tampered });
    expect(reply.status).toBe(400);
    expect(reply.headers.get("location")).toBeNull();
  }
  tick();
  const foreign = await signIn(t, authorizePath(clientId, challenge));
  expect((await submit(t, foreign.browser, { handle: foreign.handle, action: "approve", workspace: "owner-foreign", scope: "tasks:read" })).status).toBe(400);
  // A sign-in handle cannot approve, and the consent handle cannot be reused.
  const early = await openPage(t, authorizePath(clientId, challenge));
  expect((await submit(t, early.browser, { handle: early.handle, action: "approve", workspace: "owner-planner", scope: "tasks:read" })).status).toBe(400);
  const denied = await submit(t, page.browser, { handle: next, action: "deny" });
  expect(denied.status).toBe(303);
  const location = new URL(denied.headers.get("location")!);
  expect([location.searchParams.get("error"), location.searchParams.get("state"), location.searchParams.get("iss")])
    .toEqual(["access_denied", "opaque-state", origin]);
  expect((await submit(t, page.browser, { handle: next, action: "approve", workspace: "owner-planner", scope: "tasks:read" })).status).toBe(400);
  // Cancel works from the sign-in step too.
  const cancel = await openPage(t, authorizePath(clientId, challenge));
  const cancelled = await submit(t, cancel.browser, { handle: cancel.handle, action: "deny" });
  expect(new URL(cancelled.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  expect(await tableCount(t, "oauthGrants")).toBe(0);

  // Handles expire.
  const stale = await openPage(t, authorizePath(clientId, challenge));
  vi.setSystemTime(Date.now() + 11 * 60_000);
  expect((await submit(t, stale.browser, { handle: stale.handle, action: "signin", username: "owner", password })).status).toBe(400);
});

test("the MCP verifier rejects tokens with the wrong audience, issuer, key, type or lifetime", async () => {
  const t = backend();
  await seed(t);
  const { tokens } = await connect(t);
  const claims = decodeJwt(tokens.access_token);
  const current = await importPrivate(signingJwk);
  const sign = (overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {},
    key: CryptoKey | Uint8Array = current) => new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "current-key", ...header }).sign(key);
  expect((await mcp(t, await sign(), "tools/list")).status).toBe(200);
  const now = Math.floor(Date.now() / 1000);
  for (const token of [
    await sign({ aud: origin + "/other" }),
    await sign({ aud: [resource, "https://other.example"] }),
    await sign({}, { typ: "JWT" }),
    await sign({}, { kid: "unknown" }),
    await sign({}, {}, foreignKey.privateKey),
    await sign({ exp: now - 1 }),
    await sign({ iat: now, exp: now + 7200 }),
    await sign({ scope: undefined }),
    await sign({ grant_id: "A".repeat(22) }),
    await sign({ sub: "kxu_" + "A".repeat(43) }),
    await sign({ client_id: "kxc_" + "A".repeat(22) }),
  ]) {
    expect((await mcp(t, token, "tools/list")).status).toBe(401);
  }
  // A foreign issuer falls through to the (unconfigured) external verifier.
  expect((await mcp(t, await sign({ iss: "https://issuer.example" }), "tools/list")).status).toBe(401);
  // Scope escalation inside a validly signed token is still bounded by the credential.
  const escalated = await rpc(await mcp(t, await sign({ scope: "tasks:read tasks:write planning:apply" }), "tools/list"));
  expect(escalated.result.tools.map(tool => tool.name)).not.toContain("apply_plan");
  // Rotation: a token signed with the previous key verifies only while that key is published.
  const previous = await sign({}, { kid: "previous-key" }, await importPrivate(previousJwk));
  expect((await mcp(t, previous, "tools/list")).status).toBe(401);
  vi.stubEnv("KLAXON_OAUTH_PREVIOUS_JWK", JSON.stringify(previousJwk));
  expect(serverConfig()?.publicKeys).toHaveLength(2);
  expect((await mcp(t, previous, "tools/list")).status).toBe(200);
  expect(decodeProtectedHeader(tokens.access_token).kid).toBe("current-key");
});

async function importPrivate(jwk: Record<string, unknown>) {
  const { importJWK } = await import("jose");
  return importJWK(jwk, "RS256") as Promise<CryptoKey>;
}

test("the official MCP client discovers, registers, signs in and calls tools", async () => {
  const t = backend();
  await seed(t);
  const localFetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== origin) throw new Error("Unexpected origin " + url.origin);
    return t.fetch(url.pathname + url.search, init);
  };
  vi.stubGlobal("fetch", localFetch);
  const session: { verifier?: string; authorization?: URL; tokens?: StoredOAuthTokens; client?: OAuthClientInformationMixed;
    discovery?: OAuthDiscoveryState } = {};
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: { client_name: "ChatGPT", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none" },
    state: () => "sdk-state",
    clientInformation: () => session.client,
    saveClientInformation: client => { session.client = client; },
    tokens: () => session.tokens,
    saveTokens: tokens => { session.tokens = tokens; },
    saveDiscoveryState: discovery => { session.discovery = discovery; },
    discoveryState: () => session.discovery,
    saveCodeVerifier: verifier => { session.verifier = verifier; },
    codeVerifier: () => session.verifier!,
    redirectToAuthorization: url => { session.authorization = url; },
  };
  const options = { serverUrl: resource, fetchFn: localFetch };
  await armAll(t);
  expect(await auth(provider, options)).toBe("REDIRECT");
  expect(session.client?.client_id).toMatch(/^kxc_/u);
  const url = session.authorization!;
  expect(url.origin + url.pathname).toBe(origin + "/oauth/authorize");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const consent = await signIn(t, url.pathname + url.search);
  const reply = await submit(t, consent.browser, { handle: consent.handle, action: "approve", workspace: "owner-planner",
    scope: ["tasks:read"] });
  const returned = new URL(reply.headers.get("location")!);
  expect(returned.searchParams.get("state")).toBe("sdk-state");
  expect(await auth(provider, { ...options, authorizationCode: returned.searchParams.get("code")!,
    iss: returned.searchParams.get("iss")! })).toBe("AUTHORIZED");
  const agent = new Client({ name: "dot-sdk-check", version: "1" });
  try {
    await agent.connect(new StreamableHTTPClientTransport(new URL(resource), { fetch: localFetch, authProvider: provider }));
    expect((await agent.listTools()).tools.map(tool => tool.name)).toContain("list_tasks");
    const listed = await agent.callTool({ name: "get_task", arguments: { publicId: "sample-task" } });
    expect(listed.structuredContent).toMatchObject({ title: "Review sample" });
    // Expiry triggers a refresh through the SDK.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3601_000);
    const first = session.tokens!.refresh_token;
    expect((await agent.callTool({ name: "get_task", arguments: { publicId: "sample-task" } })).structuredContent)
      .toMatchObject({ title: "Review sample" });
    expect(session.tokens!.refresh_token === first).toBe(false);
  } finally {
    vi.useRealTimers();
    await agent.close();
  }
});

test("expired rows are swept and unauthorized clients are bounded", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  const { challenge } = await pkce();
  await openPage(t, authorizePath(clientId, challenge));
  expect(await tableCount(t, "oauthRequests")).toBe(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
  await registerClient(t);
  expect(await tableCount(t, "oauthRequests")).toBe(0);
  expect(await t.run(({ db }) => db.query("oauthClients").collect()).then(rows => rows.map(row => row.clientId))).not.toContain(clientId);
});

test("registration and new sign-ins need an owner-opened pairing window that one approval closes", async () => {
  const t = backend();
  const { userId, workspaceId } = await seed(t);
  const owner = t.withIdentity({ subject: userId });
  const listArgs = { workspaceId, paginationOpts: { cursor: null, numItems: 10 } };
  expect((await owner.query(anyApi.agentCredentials.list, listArgs)).oauthPairing).toEqual({ mcpUrl: resource });

  const closed = await t.fetch("/oauth/register", json({ client_name: "ChatGPT", redirect_uris: [callback] }));
  expect(closed.status).toBe(403);
  expect(await closed.json()).toMatchObject({ error: "access_denied" });
  expect(await tableCount(t, "oauthClients")).toBe(0);

  // Only a workspace owner can open it, from Settings.
  const plannerId = await t.run(async ({ db }) => {
    const id = await db.insert("users", {});
    await db.insert("memberships", { workspaceId, userId: id, role: "planner", publicId: "planner-seat", ...recordVersion });
    return id;
  });
  await expect(t.withIdentity({ subject: plannerId }).mutation(anyApi.agentCredentials.openOAuthPairing, { workspaceId }))
    .rejects.toThrow(/FORBIDDEN/u);
  const opened = await owner.mutation(anyApi.agentCredentials.openOAuthPairing, { workspaceId });
  expect(opened).toEqual({ mcpUrl: resource, armedUntil: expect.any(Number) });
  expect(opened.armedUntil - Date.now()).toBeGreaterThan(9 * 60_000);
  expect((await owner.query(anyApi.agentCredentials.list, listArgs)).oauthPairing).toEqual(opened);

  const registered = await t.fetch("/oauth/register", json({ client_name: "ChatGPT", redirect_uris: [callback] }));
  expect(registered.status).toBe(201);
  const clientId = (await registered.json()).client_id as string;
  const { verifier, challenge } = await pkce();

  // Cancelling leaves the window open; approving closes it.
  const cancel = await openPage(t, authorizePath(clientId, challenge), false);
  expect(cancel.body).toContain("<dt>Registered</dt><dd>less than a minute ago</dd>");
  expect((await submit(t, cancel.browser, { handle: cancel.handle, action: "deny" })).status).toBe(303);
  const page = await openPage(t, authorizePath(clientId, challenge), false);
  const consent = await submit(t, page.browser, { handle: page.handle, action: "signin", username: "owner", password });
  const consentBody = await consent.text();
  expect(consentBody).toContain("less than a minute ago");
  const approved = await submit(t, page.browser, { handle: handleIn(consentBody)!, action: "approve", workspace: "owner-planner", scope: "tasks:read" });
  expect(approved.status).toBe(303);
  expect(await t.run(({ db }) => db.query("oauthPairings").collect())).toEqual([]);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  expect((await exchange(t, { client_id: clientId, code, code_verifier: verifier })).status).toBe(200);

  // Closed again: no new sign-in page and no redirect, and existing access keeps working.
  const refused = await t.fetch(authorizePath(clientId, challenge));
  expect(refused.status).toBe(403);
  expect(refused.headers.get("location")).toBeNull();
  expect(await refused.text()).toContain("Connection window closed");
  expect(await t.run(({ db }) => db.query("oauthRequests").collect())).toEqual([]);
  expect((await t.fetch("/oauth/register", json({ redirect_uris: [callback] }))).status).toBe(403);
});

test("an approval after the owner's window lapses is refused, and an old registration shows its age", async () => {
  const t = backend();
  const { userId } = await seed(t);
  vi.useFakeTimers({ toFake: ["Date"] });
  const clientId = await registerClient(t);
  const createdAt = Date.now() - 2 * 60_000 - 5_000;
  await t.run(async ({ db }) => {
    const row = (await db.query("oauthClients").collect())[0];
    await db.patch(row._id, { createdAt });
  });
  const { challenge } = await pkce();
  const consent = await signIn(t, authorizePath(clientId, challenge));
  expect(consent.body).toContain("<dt>Registered</dt><dd>2 minutes ago</dd>");
  await t.run(async ({ db }) => {
    const row = (await db.query("oauthPairings").withIndex("by_user", q => q.eq("userId", userId)).first())!;
    await db.patch(row._id, { armedUntil: Date.now() + 60_000 });
  });
  vi.setSystemTime(Date.now() + 2 * 60_000);
  const late = await submit(t, consent.browser, { handle: consent.handle, action: "approve", workspace: "owner-planner", scope: "tasks:read" });
  expect(late.status).toBe(403);
  expect(late.headers.get("location")).toBeNull();
  expect(await late.text()).toContain("Connection window closed");
  expect(await tableCount(t, "oauthGrants")).toBe(0);
  expect(await tableCount(t, "oauthCodes")).toBe(0);
});

test("unapproved registrations and their requests cannot crowd out the owner", async () => {
  const t = backend();
  const { userId, workspaceId } = await seed(t);
  await armAll(t);
  await t.run(async ({ db }) => {
    for (let index = 0; index < 50; index++) {
      await db.insert("oauthClients", { clientId: "kxc_" + String(index).padStart(22, "x"), name: "Spam", redirectUris: [callback], createdAt: Date.now() - index });
    }
    for (let index = 0; index < 500; index++) {
      await db.insert("oauthRequests", { handleHash: "spam" + index, browserHash: "x", clientId: "kxc_" + "s".repeat(22), redirectUri: callback,
        codeChallenge: "x", scopes: ["tasks:read"], clientApproved: false, stage: "signin", failures: 0, expiresAt: Date.now() + 600_000 });
    }
    await db.insert("oauthThrottles", { key: "register", count: 20, resetsAt: Date.now() + 3_600_000 });
  });
  expect((await t.fetch("/oauth/register", json({ redirect_uris: [callback] }))).status).toBe(429);
  // Opening the window from Settings resets the registration budget.
  await t.withIdentity({ subject: userId }).mutation(anyApi.agentCredentials.openOAuthPairing, { workspaceId });
  const clientId = await registerClient(t);
  // The oldest unapproved registration gave way.
  expect(await tableCount(t, "oauthClients")).toBe(50);
  const { verifier, challenge } = await pkce();
  const code = await approve(t, clientId, challenge);
  expect((await exchange(t, { client_id: clientId, code, code_verifier: verifier })).status).toBe(200);
  // Requests for approved clients have their own deployment-wide cap.
  await t.run(async ({ db }) => {
    for (let index = 0; index < 500; index++) {
      await db.insert("oauthRequests", { handleHash: "busy" + index, browserHash: "x", clientId: "kxc_" + "a".repeat(22), redirectUri: callback,
        codeChallenge: "x", scopes: ["tasks:read"], clientApproved: true, stage: "signin", failures: 0, expiresAt: Date.now() + 600_000 });
    }
  });
  await armAll(t);
  expect((await t.fetch(authorizePath(clientId, challenge))).status).toBe(429);
});

test("a lost refresh response can be retried for a minute without revoking the grant", async () => {
  const t = backend();
  await seed(t);
  vi.useFakeTimers({ toFake: ["Date"] });
  const { clientId, tokens } = await connect(t);
  const first = await (await refresh(t, clientId, tokens.refresh_token)).json() as Tokens;
  // The client never saw `first` and retries with the token it still holds.
  const retried = await refresh(t, clientId, tokens.refresh_token);
  expect(retried.status).toBe(200);
  const second = await retried.json() as Tokens;
  expect((await refresh(t, clientId, first.refresh_token)).status).toBe(400);
  expect((await mcp(t, second.access_token, "tools/list")).status).toBe(200);
  const third = await (await refresh(t, clientId, second.refresh_token)).json() as Tokens;
  expect((await mcp(t, third.access_token, "tools/list")).status).toBe(200);
  // Once the successor has been used, the old token is reuse and revokes the grant.
  expect((await refresh(t, clientId, tokens.refresh_token)).status).toBe(400);
  expect((await mcp(t, third.access_token, "tools/list")).status).toBe(401);

  // A retry after the minute is reuse too, even while the successor is unused.
  const again = await connect(t);
  await refresh(t, again.clientId, again.tokens.refresh_token);
  vi.setSystemTime(Date.now() + 61_000);
  expect((await refresh(t, again.clientId, again.tokens.refresh_token)).status).toBe(400);
  expect((await mcp(t, again.tokens.access_token, "tools/list")).status).toBe(401);
});

test("a signing key that does not import or match its public half leaves the server off", async () => {
  const t = backend();
  const other = await exportJWK((await generateKeyPair("RS256", { extractable: true })).publicKey);
  for (const key of [{ ...signingJwk, n: other.n }, { ...signingJwk, d: base64url.encode(new Uint8Array(256)) }]) {
    vi.stubEnv("KLAXON_OAUTH_SIGNING_JWK", JSON.stringify(key));
    expect(serverConfig()).toBeDefined();
    expect((await t.fetch("/.well-known/oauth-authorization-server")).status).toBe(404);
    expect((await t.fetch("/oauth/jwks")).status).toBe(404);
    expect((await mcp(t, undefined, "tools/list")).headers.get("www-authenticate")).toBe("Bearer");
  }
});

test("an account recovery revokes the owner's built-in OAuth grants", async () => {
  const t = backend();
  const { userId } = await seed(t);
  const { clientId, tokens } = await connect(t);
  const recoveryCode = "a".repeat(64);
  await t.run(async ({ db }) => db.insert("accountRecovery", { userId,
    codeDigest: await sha256(new TextEncoder().encode(recoveryCode)) }));
  expect(await t.mutation(anyApi.auth.recoverAccount, { username: "owner", password: "a brand new passphrase",
    recoveryCode, newRecoveryCode: "b".repeat(64) })).toEqual({ status: "ok" });
  expect((await mcp(t, tokens.access_token, "tools/list")).status).toBe(401);
  expect((await refresh(t, clientId, tokens.refresh_token)).status).toBe(400);
  expect(await t.run(async ({ db }) => (await db.query("oauthGrants").collect()).map(row => row.revokedAt !== undefined))).toEqual([true]);
  expect(await t.run(({ db }) => db.query("oauthPairings").withIndex("by_user", q => q.eq("userId", userId)).collect())).toEqual([]);
});

test("two authorizations in different tabs keep separate browser cookies", async () => {
  const t = backend();
  await seed(t);
  const clientId = await registerClient(t);
  const { challenge } = await pkce();
  const first = await openPage(t, authorizePath(clientId, challenge));
  const second = await openPage(t, authorizePath(clientId, challenge));
  expect(first.browser.request === second.browser.request).toBe(false);
  const both = { ...first.browser, cookie: first.browser.cookie + "; " + second.browser.cookie };
  const reply = await submit(t, both, { handle: first.handle, action: "signin", username: "owner", password });
  expect(reply.status).toBe(200);
  const other = await submit(t, { ...second.browser, cookie: both.cookie }, { handle: second.handle, action: "deny" });
  expect(other.status).toBe(303);
  expect(other.headers.get("set-cookie")).toContain(`__Host-klaxon-oauth-${second.browser.request}=; Path=/`);
  // A cookie from the other tab does not stand in for this one.
  const third = await openPage(t, authorizePath(clientId, challenge));
  expect((await submit(t, { ...third.browser, cookie: first.browser.cookie }, { handle: third.handle, action: "deny" })).status).toBe(400);
});

test("Gemini connects: six registered callbacks keep the allowlisted one, a refresh-only scope and a Basic header", async () => {
  const gemini = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-0123456789abcdef";
  vi.stubEnv("KLAXON_OAUTH_REDIRECT_URIS", `${callback} https://chatgpt.com/connector/oauth/* ${gemini}`);
  const t = backend();
  await seed(t);
  await armAll(t);
  const id = gemini.split("/").at(-1);
  const relays = ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"].flatMap(host =>
    ["r", "a"].map(path => `https://${host}.googleusercontent.com/${path}/${id}`));
  expect(relays).toHaveLength(6);
  const registered = await t.fetch("/oauth/register", json({ redirect_uris: relays, token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: "offline_access" }));
  expect(registered.status).toBe(201);
  const client = await registered.json();
  expect(client).toMatchObject({ redirect_uris: [gemini], token_endpoint_auth_method: "none" });
  expect(client).not.toHaveProperty("client_secret");
  // Asking only for a refresh token offers every permission for the owner to choose from.
  const refreshOnly = await t.fetch(authorizePath(client.client_id, (await pkce()).challenge, { redirect_uri: gemini, scope: "offline_access" }));
  expect(refreshOnly.status).toBe(200);
  expect(await refreshOnly.text()).toContain("Undo task changes made by agents");
  // Only the registered callback can start a sign-in.
  const { verifier, challenge } = await pkce();
  const sandbox = await t.fetch(authorizePath(client.client_id, challenge, { redirect_uri: relays[2] }));
  expect(await sandbox.text()).toContain("not registered with Klaxon");

  // Gemini's state is an opaque value of about 2,400 characters, and it comes back exactly.
  const state = "G" + "a1-_.~".repeat(400);
  const consent = await signIn(t, authorizePath(client.client_id, challenge, { redirect_uri: gemini, scope: "offline_access", state }));
  const approved = await submit(t, consent.browser, { handle: consent.handle, action: "approve", workspace: "owner-planner",
    scope: ["tasks:read"] });
  // Google's relay redirects again, which form-action would block after a form post, so the answer is a page.
  expect(approved.status).toBe(200);
  expect(approved.headers.get("location")).toBeNull();
  expect(approved.headers.get("content-security-policy")).toContain("default-src 'none'");
  const page = await approved.text();
  const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/u.exec(page)![1].replaceAll("&amp;", "&");
  expect(page).toContain(`<a href="${/url=([^"]+)"/u.exec(page)![1]}">Continue</a>`);
  const location = new URL(target);
  expect(location.origin + location.pathname).toBe(gemini);
  expect(location.searchParams.get("state")).toBe(state);
  expect(location.searchParams.get("iss")).toBe(origin);
  const reply = await t.fetch("/oauth/token", form({ grant_type: "authorization_code", code: location.searchParams.get("code")!,
    code_verifier: verifier, redirect_uri: gemini, resource }, { authorization: "Basic " + btoa(client.client_id + ":") }));
  expect(reply.status).toBe(200);
  const tokens = await reply.json() as Tokens;
  expect(tokens.scope).toBe("tasks:read");
  const tools = (await rpc(await mcp(t, tokens.access_token, "tools/list"))).result.tools.map(tool => tool.name);
  expect(tools).toContain("get_task");
  expect(tools).not.toContain("create_task");
  // A refresh asking only for offline_access keeps the granted permission.
  const renewed = await t.fetch("/oauth/token", form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token,
    scope: "offline_access", resource }, { authorization: "Basic " + btoa(client.client_id + ":") }));
  expect(renewed.status).toBe(200);
  expect((await renewed.json() as Tokens).scope).toBe("tasks:read");

  // A state longer than 8,192 characters is refused, and it is too long to echo.
  const tooLong = await t.fetch(authorizePath(client.client_id, challenge, { redirect_uri: gemini, state: "x".repeat(8193) }));
  expect(tooLong.status).toBe(302);
  expect(new URL(tooLong.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

  // Too many callbacks, or none allowlisted, are still refused.
  expect((await t.fetch("/oauth/register", json({ redirect_uris: Array.from({ length: 17 }, (_, n) => `${gemini}${n}`) }))).status).toBe(400);
  expect((await t.fetch("/oauth/register", json({ redirect_uris: relays.slice(1) }))).status).toBe(400);
});
