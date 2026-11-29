import { afterEach, expect, test, vi } from "vitest";
import { anyApi, httpRouter } from "convex/server";
import { convexTest } from "convex-test";
import { exchangeLinearAuthorization, linearAuthorizationUrl, linearOAuthConfig, readLinearCallback } from "../convex/model/linearOAuth";
import { defineLinearOAuthCallback } from "../convex/model/linearOAuthCallback";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const redirectUri = "https://planner.example/integrations/linear/callback";
const config = { clientId: "example-client", clientSecret: "example-secret", redirectUri };
const state = "s".repeat(43);
const verifier = "v".repeat(43);
const grant = { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "bearer", scope: ["read"], expires_in: 300 };
const success = { data: { viewer: { id: "saved-viewer" } } };
const json = (value: unknown) => Response.json(value);
afterEach(() => vi.unstubAllEnvs());

test("start requests only read scope at Linear with S256 and the configured callback", () => {
  vi.stubEnv("KLAXON_LINEAR_CLIENT_ID", config.clientId);
  vi.stubEnv("KLAXON_LINEAR_CLIENT_SECRET", config.clientSecret);
  vi.stubEnv("KLAXON_LINEAR_REDIRECT_URI", redirectUri);
  const url = new URL(linearAuthorizationUrl(linearOAuthConfig(), state, verifier));
  expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
  expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: config.clientId, redirect_uri: redirectUri,
    response_type: "code", scope: "read", state, code_challenge: verifier, code_challenge_method: "S256" });
  const path = "/integrations/linear/callback";
  for (const invalid of ["http://untrusted.example" + path, redirectUri + "?next=x", redirectUri + "#",
    "https://user@planner.example" + path, "http://127.0.0.1" + path, "https://planner.example/wrong"]) {
    vi.stubEnv("KLAXON_LINEAR_REDIRECT_URI", invalid);
    expect(() => linearOAuthConfig()).toThrow("LINEAR_AUTHORIZATION_UNAVAILABLE");
  }
  vi.stubEnv("KLAXON_LINEAR_REDIRECT_URI", "http://127.0.0.1:3331" + path);
  expect(linearOAuthConfig().redirectUri).toBe("http://127.0.0.1:3331" + path);
});

test("callback parsing distinguishes provider denial from malformed or ambiguous responses", () => {
  const request = (query: string) => new Request(redirectUri + "?" + query);
  expect(readLinearCallback(request("state=" + state + "&code=fixture-code"))).toEqual({ state, code: "fixture-code" });
  expect(readLinearCallback(request("error=access_denied&state=" + state))).toEqual({ state });
  for (const query of ["code=x", "state=x&code=y", "state=" + state, "state=" + state + "&code=x&code=y",
    "state=" + state + "&state=" + state + "&code=x", "state=" + state + "&code=x&error=access_denied",
    "state=" + state + "&code=" + "a".repeat(8300)]) {
    expect(() => readLinearCallback(request(query))).toThrow();
  }
});

test("exchange posts the PKCE verifier and validates the viewer before returning the short-lived grant", async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(json(grant)).mockResolvedValueOnce(json(success));
  const now = Date.now();
  const result = await exchangeLinearAuthorization(transport, config, "fixture-code", verifier, "saved-viewer");
  expect(result).toMatchObject({ accessToken: grant.access_token, refreshToken: grant.refresh_token });
  expect(result.expiresAt).toBeGreaterThanOrEqual(now + 300_000);
  expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000);
  const [[tokenUrl, token], [viewerUrl, viewer]] = transport.mock.calls;
  expect(tokenUrl).toBe("https://api.linear.app/oauth/token");
  expect(token).toMatchObject({ method: "POST", redirect: "error" });
  expect(Object.fromEntries(new URLSearchParams(String(token?.body)))).toEqual({ grant_type: "authorization_code",
    client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: redirectUri, code: "fixture-code", code_verifier: verifier });
  expect(viewerUrl).toBe("https://api.linear.app/graphql");
  expect(viewer).toMatchObject({ method: "POST", redirect: "error" });
  expect(new Headers(viewer?.headers).get("authorization")).toBe("Bearer " + grant.access_token);
  expect(JSON.parse(String(viewer?.body)).query).toMatch(/^query\s*(\w+\s*)?\{\s*viewer\s*\{\s*id\s*\}\s*\}$/);
});

test("invalid tokens, wider scopes, oversized responses and viewer mismatches cannot yield a credential", async () => {
  for (const response of [json({ ...grant, scope: "read write" }), json({ ...grant, scope: undefined }),
    json({ ...grant, token_type: "other" }), json({ ...grant, expires_in: -1 }), json({ ...grant, access_token: "two words" }),
    new Response("fixture downstream detail", { status: 403 }), new Response("x".repeat(40_000))]) {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    await expect(exchangeLinearAuthorization(transport, config, "code", verifier, "saved-viewer")).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  }
  for (const data of [{ data: { viewer: { id: "different" } } }, { ...success, errors: [{ message: "fixture detail" }] }]) {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ ...grant, scope: "read" })).mockResolvedValueOnce(json(data));
    await expect(exchangeLinearAuthorization(transport, config, "code", verifier, "saved-viewer")).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(2);
  }
});

async function fixture(send: typeof fetch) {
  vi.stubEnv("KLAXON_LINEAR_CLIENT_ID", config.clientId);
  vi.stubEnv("KLAXON_LINEAR_CLIENT_SECRET", config.clientSecret);
  vi.stubEnv("KLAXON_LINEAR_REDIRECT_URI", redirectUri);
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "A".repeat(43));
  const router = httpRouter();
  const path = "/integrations/linear/callback";
  router.route({ path, method: "GET", handler: defineLinearOAuthCallback(send) });
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/linearAuthorization.ts": () => import("../convex/linearAuthorization"),
    "../convex/http.ts": async () => ({ default: router }),
  } });
  const { workspaceId, userId, connectionId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "oauth-callback");
    const userId = (await db.get("workspaces", workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, role: "owner", publicId: "owner" });
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "linear", provider: "linear", accountId: "saved-viewer", requestedScopes: ["read"], scopeIds: ["team"],
      state: "reauthorization_required" });
    return { workspaceId, userId, connectionId };
  });
  const started = await t.withIdentity({ subject: userId }).mutation(anyApi.linearAuthorization.start, {
    workspaceId, publicId: "linear", expectedRevision: 1, operationId: crypto.randomUUID(),
  });
  const proof = new URL(started.authorizationUrl).searchParams.get("state")!;
  return { t, connectionId, proof, callback: (query: string) => t.fetch(path + "?state=" + proof + "&" + query) };
}

test("provider denial consumes the same attempt and a replay cannot call the provider", async () => {
  const send = vi.fn<typeof fetch>();
  const f = await fixture(send);
  const denied = await f.callback("error=access_denied&error_description=fixture-private-description");
  const text = await denied.text();
  expect(denied.status).toBe(400);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  expect(denied.headers.get("referrer-policy")).toBe("no-referrer");
  expect(denied.headers.get("location")).toBeNull();
  expect(text).not.toContain("fixture-private-description");
  expect(text).not.toContain(f.proof);
  const replay = await f.callback("code=fixture-unused-code");
  expect(replay.status).toBe(400);
  expect(await replay.text()).toBe(text);
  expect(send).not.toHaveBeenCalled();
  expect(await f.t.run(({ db }) => db.query("integrationSecrets").first())).toBeNull();
});

test("consent withdrawn while the provider verifies the viewer prevents final storage", async () => {
  const send = vi.fn<typeof fetch>();
  const f = await fixture(send);
  send.mockResolvedValueOnce(json(grant)).mockImplementationOnce(async () => {
    await f.t.run(({ db }) => db.patch("integrationConnections", f.connectionId, { state: "disconnected", revision: 2 }));
    return json(success);
  });
  const failed = await f.callback("code=fixture-private-code");
  const text = await failed.text();
  expect(failed.status).toBe(400);
  expect(send).toHaveBeenCalledTimes(2);
  for (const value of [grant.access_token, grant.refresh_token, config.clientSecret, "fixture-private-code", f.proof]) {
    expect(text).not.toContain(value);
  }
  expect(await f.t.run(({ db }) => db.query("integrationSecrets").first())).toBeNull();
});
