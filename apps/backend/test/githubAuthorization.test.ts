import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { providerTitleDigest } from "../convex/model/connectionPolicy";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const callbackPath = "/integrations/github/callback";
const redirectUri = "http://127.0.0.1:3241" + callbackPath;
let privateKey: string;
beforeAll(async () => {
  const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256",
    modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
  privateKey = "-----BEGIN PRIVATE KEY-----\n" + btoa(String.fromCharCode(...bytes)) + "\n-----END PRIVATE KEY-----";
});

async function fixture(accountId = "123", checks = false) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  vi.stubEnv("KLAXON_GITHUB_APP_ID", "42");
  vi.stubEnv("KLAXON_GITHUB_CLIENT_ID", "Iv1.synthetic");
  vi.stubEnv("KLAXON_GITHUB_CLIENT_SECRET", "synthetic-client-secret");
  vi.stubEnv("KLAXON_GITHUB_REDIRECT_URI", redirectUri);
  vi.stubEnv("KLAXON_GITHUB_PRIVATE_KEY", privateKey);
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/githubAuthorization.ts": () => import("../convex/githubAuthorization"),
    "../convex/linearAuthorization.ts": () => import("../convex/linearAuthorization"),
    "../convex/http.ts": () => import("../convex/http"),
  } });
  const { workspaceId, userId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "github");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    return { workspaceId, userId };
  });
  const owner = t.withIdentity({ subject: userId });
  const requestedScopes = checks ? ["checks:read", "pull_requests:read"] : ["pull_requests:read"];
  const { targetPublicId: publicId } = await owner.mutation(anyApi.connections.consent, { workspaceId,
    provider: "github", accountId, scopeIds: ["owner/repo"], requestedScopes,
    metadataPolicy: "minimal", operationId: crypto.randomUUID() });
  const args = { workspaceId, publicId, expectedRevision: 1, operationId: crypto.randomUUID() };
  const start = (operationId = args.operationId) => owner.mutation(anyApi.githubAuthorization.start, { ...args, operationId });
  async function begin() {
    const url = new URL((await start()).authorizationUrl);
    const state = url.searchParams.get("state")!;
    return { url, state, stateHash: await providerTitleDigest(state) };
  }
  const claim = (stateHash: string) => t.mutation(anyApi.githubAuthorization.claim, { stateHash });
  async function grant(stateHash: string) {
    const c = await claim(stateHash);
    return { stateHash, accountId, grantedScopes: requestedScopes,
      ...await sealProviderTokens(c.binding, c.expectedSecretRevision + 1, { accessToken: "synthetic-installation-token" }) };
  }
  const finish = (values: Awaited<ReturnType<typeof grant>>) => t.mutation(anyApi.githubAuthorization.finish, values);
  return { t, owner, args, start, begin, claim, grant, finish, requestedScopes };
}

test("replaying a start yields the same GitHub handoff and claim only succeeds once", async () => {
  const f = await fixture();
  const { url, stateHash } = await f.begin();
  expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
  expect((await f.start()).authorizationUrl).toBe(url.href);
  await expect(f.t.mutation(anyApi.linearAuthorization.claim, { stateHash })).rejects.toThrow();
  const grant = await f.grant(stateHash);
  await expect(f.claim(stateHash)).rejects.toThrow();
  await f.finish(grant);
  await expect(f.finish(grant)).rejects.toThrow();
  expect(await f.t.run(({ db }) => db.query("integrationConnections").unique())).toMatchObject({
    accountId: "123", scopeIds: ["owner/repo"], state: "active", revision: 2, grantedScopes: ["pull_requests:read"],
  });
});

test.each(["installation-name", "01", "0", "9007199254740992"])(
  "legacy installation ID %s stays saved and requires fresh consent to start GitHub sign-in", async accountId => {
    const f = await fixture(accountId);
    await expect(f.start()).rejects.toThrow(/GITHUB_CONSENT_REQUIRED/);
    expect(await f.t.run(({ db }) => db.query("githubAuthorizationAttempts").first())).toBeNull();
    expect(await f.t.run(({ db }) => db.query("integrationConnections").unique())).toMatchObject({ accountId, revision: 1 });
  });

test.each(["app", "client", "callback", "installation", "repositories", "checks"] as const)(
  "a changed %s blocks claim against the saved GitHub consent", async change => {
    const f = await fixture();
    const { stateHash } = await f.begin();
    if (change === "app") vi.stubEnv("KLAXON_GITHUB_APP_ID", "43");
    if (change === "client") vi.stubEnv("KLAXON_GITHUB_CLIENT_ID", "Iv1.other");
    if (change === "callback") vi.stubEnv("KLAXON_GITHUB_REDIRECT_URI", "http://127.0.0.1:3242" + callbackPath);
    if (["installation", "repositories", "checks"].includes(change)) await f.t.run(async ({ db }) => {
      const connection = (await db.query("integrationConnections").unique())!;
      const patch = change === "installation" ? { accountId: "124" } :
        change === "repositories" ? { scopeIds: ["owner/other"] } : { requestedScopes: ["checks:read", "pull_requests:read"] };
      await db.patch(connection._id, patch);
    });
    await expect(f.claim(stateHash)).rejects.toThrow();
    expect(await f.t.run(({ db }) => db.query("integrationSecrets").first())).toBeNull();
  });

test.each(["disconnect", "superseded", "owner", "revision", "expiry", "app", "overgrant", "undergrant"] as const)(
  "a changed %s prevents installation after GitHub claim", async change => {
    const f = await fixture("123", change === "undergrant");
    const { stateHash } = await f.begin();
    const args = await f.grant(stateHash);
    if (change === "disconnect") {
      await f.owner.mutation(anyApi.connections.disconnect, { ...f.args, operationId: crypto.randomUUID() });
      expect(await f.t.run(({ db }) => db.query("githubAuthorizationAttempts").first())).toBeNull();
    }
    if (change === "superseded") await f.start(crypto.randomUUID());
    if (change === "owner") await f.t.run(async ({ db }) => db.delete((await db.query("memberships").unique())!._id));
    if (change === "revision") await f.t.run(async ({ db }) => db.patch((await db.query("integrationConnections").unique())!._id, { revision: 2 }));
    if (change === "expiry") await f.t.run(async ({ db }) => db.patch((await db.query("githubAuthorizationAttempts").unique())!._id, { expiresAt: Date.now() }));
    if (change === "app") vi.stubEnv("KLAXON_GITHUB_APP_ID", "43");
    if (change === "overgrant") args.grantedScopes = ["pull_requests:read", "checks:read"];
    if (change === "undergrant") args.grantedScopes = ["pull_requests:read"];
    await expect(f.finish(args)).rejects.toThrow();
    expect(await f.t.run(({ db }) => db.query("integrationSecrets").first())).toBeNull();
  });

test("provider denial consumes GitHub state without exposing callback details", async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", send);
  const f = await fixture();
  const { state } = await f.begin();
  const path = callbackPath + "?state=" + state;
  const denied = await f.t.fetch(path + "&error=access_denied&error_description=private-description");
  expect(denied.status).toBe(400);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  expect(denied.headers.get("referrer-policy")).toBe("no-referrer");
  const failureMessage = await denied.text();
  expect(failureMessage).toBe("GitHub sign-in was not completed. Review the saved installation ID, selected repositories, and administrator access in Klaxon Settings, then start again.");
  const replay = await f.t.fetch(path + "&code=private-code");
  expect(replay.status).toBe(400);
  expect(await replay.text()).toBe(failureMessage);
  expect(send).not.toHaveBeenCalled();
});

test.each([false, true])("the registered callback stores only a scoped installation token with checks=%s", async checks => {
  const requested = { metadata: "read", pull_requests: "read", ...(checks ? { checks: "read" } : {}) };
  const expiresAt = Date.now() + 3600_000;
  const repo = { id: 10, full_name: "owner/repo" };
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ token_type: "bearer", scope: "", access_token: "synthetic-user-token" }))
    .mockResolvedValueOnce(Response.json({ id: 123, app_id: 42, target_type: "Organization", repository_selection: "selected", suspended_at: null,
      permissions: { ...requested, checks: "read" } }))
    .mockResolvedValueOnce(Response.json({ total_count: 1, repositories: [{ ...repo, permissions: { admin: true } }] }))
    .mockResolvedValueOnce(Response.json({ type: "User", id: 343, login: "verified-owner" }))
    .mockResolvedValueOnce(Response.json({ token: "synthetic-installation-token", expires_at: new Date(expiresAt).toISOString(),
      repository_selection: "selected", permissions: requested }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ total_count: 1, repositories: [repo] }));
  vi.stubGlobal("fetch", send);
  const f = await fixture("123", checks);
  const { state } = await f.begin();
  const callback = await f.t.fetch(callbackPath + "?state=" + state + "&code=synthetic-code");
  expect(callback.status, "Requested provider paths: " + send.mock.calls.map(([url]) => new URL(String(url)).pathname).join(", ")).toBe(200);
  expect(await callback.text()).toBe("GitHub sign-in complete. Return to Klaxon Settings.");
  const [connection, secret, stored] = await f.t.run(async ({ db }) => [await db.query("integrationConnections").unique(),
    await db.query("integrationSecrets").unique(), JSON.stringify([await db.query("githubAuthorizationAttempts").collect(),
      await db.query("operationReceipts").collect(), await db.query("activityEvents").collect()])] as const);
  expect(connection).toMatchObject({ revision: 2, grantedScopes: f.requestedScopes });
  expect(await openProviderTokens(connection!, 1, secret!)).toEqual({ accessToken: "synthetic-installation-token", expiresAt,
    githubInstallation: { appId: "42", clientId: "Iv1.synthetic", installationId: "123", userId: 343, login: "verified-owner",
      repositories: [{ name: "owner/repo", id: 10 }] } });
  for (const raw of [state, "synthetic-code", "synthetic-user-token", "synthetic-installation-token", "verified-owner", privateKey]) {
    expect(JSON.stringify([connection, secret, stored])).not.toContain(raw);
  }
});
