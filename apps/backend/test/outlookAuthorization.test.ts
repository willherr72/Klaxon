import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { providerTitleDigest } from "../convex/model/connectionPolicy";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => vi.unstubAllEnvs());

const tenantId = "c122b85b-b74f-4ce7-8b6c-f142f0515160";
const clientId = "dcd704e8-a5be-48c7-a78f-ede7efdec4ee";
const accountId = "8587ebd1-b76c-4da4-b306-c675bca78869";

async function fixture(tenantAtConsent: string = tenantId) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", tenantAtConsent || undefined);
  vi.stubEnv("KLAXON_OUTLOOK_CLIENT_ID", clientId);
  vi.stubEnv("KLAXON_OUTLOOK_CLIENT_SECRET", "synthetic-client-secret");
  const redirectUri = "http://127.0.0.1:3241/integrations/outlook/callback";
  vi.stubEnv("KLAXON_OUTLOOK_REDIRECT_URI", redirectUri);
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/linearAuthorization.ts": () => import("../convex/linearAuthorization"),
    "../convex/outlookAuthorization.ts": () => import("../convex/outlookAuthorization"),
  } });
  const { workspaceId, userId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "outlook");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    return { workspaceId, userId };
  });
  const owner = t.withIdentity({ subject: userId });
  const { targetPublicId: publicId } = await owner.mutation(anyApi.connections.consent, { workspaceId,
    provider: "outlook", accountId, scopeIds: ["calendar-1"], requestedScopes: ["Calendars.ReadBasic"],
    metadataPolicy: "busy_only", operationId: crypto.randomUUID() });
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", tenantId);
  const args = { workspaceId, publicId, expectedRevision: 1, operationId: crypto.randomUUID() };
  const start = (operationId = args.operationId) => owner.mutation(anyApi.outlookAuthorization.start, { ...args, operationId });
  async function begin() {
    const url = new URL((await start()).authorizationUrl);
    return { url, stateHash: await providerTitleDigest(url.searchParams.get("state")!) };
  }
  const claim = (stateHash: string) => t.mutation(anyApi.outlookAuthorization.claim, { stateHash });
  const tokens = { accessToken: "fixture-calendar" };
  async function finishArgs(stateHash: string) {
    const c = await claim(stateHash);
    return { stateHash, accountId, grantedScopes: ["Calendars.ReadBasic"],
      ...await sealProviderTokens(c.binding, c.expectedSecretRevision + 1, tokens) };
  }
  const finish = (grant: Awaited<ReturnType<typeof finishArgs>>) => t.mutation(anyApi.outlookAuthorization.finish, grant);
  return { t, owner, args, start, begin, claim, finishArgs, finish, tokens, redirectUri };
}

test("saved Outlook consent binds one callback to its tenant, original account, calendars and privacy choice", async () => {
  const f = await fixture();
  const { url, stateHash } = await f.begin();
  expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/authorize");
  expect(url.searchParams.get("redirect_uri")).toBe(f.redirectUri);
  expect(url.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url.searchParams.get("nonce")).not.toBe(url.searchParams.get("state"));
  expect((await f.start()).authorizationUrl).toBe(url.href);
  await expect(f.t.mutation(anyApi.linearAuthorization.claim, { stateHash })).rejects.toThrow();
  const grant = await f.finishArgs(stateHash);
  await expect(f.claim(stateHash)).rejects.toThrow();
  await f.finish(grant);
  await expect(f.finish(grant)).rejects.toThrow();
  const [connection, secret, attempts] = await f.t.run(({ db }) => Promise.all([
    db.query("integrationConnections").unique(), db.query("integrationSecrets").unique(),
    db.query("outlookAuthorizationAttempts").collect(),
  ]));
  expect(connection).toMatchObject({ provider: "outlook", grantedScopes: ["Calendars.ReadBasic"], accountId,
    metadataPolicy: "busy_only", scopeIds: ["calendar-1"], revision: 2 });
  expect(attempts).toEqual([]);
  expect(await openProviderTokens(connection!, 1, secret!)).toEqual(f.tokens);
});

const otherTenant = "46d09735-277c-4af6-b256-b3ccf0f8a4c1";

test("an Outlook attempt issued before GitHub support completes with its original verifier and OIDC nonce", async () => {
  const f = await fixture();
  const nonce = "196ef127-c2be-4ce6-bc1a-462f356e303f";
  const stateHash = "cfc5441468e04e4acb1da44b31b21e731e6b6a0ebcb3b20a3b821392aea1f989";
  await f.t.run(async ({ db }) => {
    const connection = (await db.query("integrationConnections").unique())!;
    await db.insert("outlookAuthorizationAttempts", { connectionId: connection._id, workspaceId: connection.workspaceId,
      userId: connection.userId, connectionRevision: 1, secretRevision: 0, operationId: f.args.operationId, nonce, stateHash,
      clientId, redirectUri: f.redirectUri, tenantId, expiresAt: Date.now() + 60_000 });
  });
  const pending = await f.claim(stateHash);
  const { outlookVerifier, outlookOidcNonce } = await import("../convex/model/providerAuthorizationProof");
  expect(await outlookVerifier(pending.nonce)).toBe("MGontK9Q4TiJMDzCTkSjWdCatB_K_jT8qydEjf1vFKs");
  expect(await outlookOidcNonce(pending.nonce)).toBe("l1LLi116Df36FRJx6j9bpcALrj96xZnt-Kcu99SbQks");
  await f.finish({ stateHash, accountId, grantedScopes: ["Calendars.ReadBasic"], ...await sealProviderTokens(pending.binding, 1, f.tokens) });
  expect(await f.t.run(({ db }) => db.query("integrationConnections").unique())).toMatchObject({ state: "active", revision: 2 });
});

test("a saved Outlook consent survives configuration changes, attempt expiry and disconnect with its original tenant", async () => {
  const f = await fixture();
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", otherTenant);
  await expect(f.start()).rejects.toThrow(/OUTLOOK_CONSENT_REQUIRED/);
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", tenantId);
  await f.begin();
  await f.t.run(async ({ db }) => {
    const attempt = (await db.query("outlookAuthorizationAttempts").unique())!;
    await db.patch(attempt._id, { expiresAt: Date.now() - 1 });
  });
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", otherTenant);
  await expect(f.start(crypto.randomUUID())).rejects.toThrow(/OUTLOOK_CONSENT_REQUIRED/);
  await f.owner.mutation(anyApi.connections.disconnect, { ...f.args, operationId: crypto.randomUUID() });
  const prior = await f.t.run(({ db }) => db.query("integrationConnections").unique());
  expect(prior).toMatchObject({ outlookTenantId: tenantId, state: "disconnected" });
  const replacement = await f.owner.mutation(anyApi.connections.consent, { workspaceId: f.args.workspaceId,
    provider: "outlook", accountId, scopeIds: ["calendar-1"], requestedScopes: ["Calendars.ReadBasic"],
    metadataPolicy: "busy_only", operationId: crypto.randomUUID() });
  expect(replacement.targetPublicId).not.toBe(f.args.publicId);
  const url = new URL((await f.owner.mutation(anyApi.outlookAuthorization.start,
    { ...f.args, publicId: replacement.targetPublicId, operationId: crypto.randomUUID() })).authorizationUrl);
  expect(url.pathname).toBe("/" + otherTenant + "/oauth2/v2.0/authorize");
});

test("the first explicit sign-in pins a previously unconfigured new consent beyond a successful callback", async () => {
  const f = await fixture("");
  const connection = () => f.t.run(({ db }) => db.query("integrationConnections").unique());
  expect(await connection()).not.toHaveProperty("outlookTenantId");
  const { stateHash } = await f.begin();
  expect(await connection()).toMatchObject({ outlookTenantId: tenantId, revision: 1 });
  await f.finish(await f.finishArgs(stateHash));
  vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", otherTenant);
  await expect(f.owner.mutation(anyApi.outlookAuthorization.start, { ...f.args, expectedRevision: 2,
    operationId: crypto.randomUUID() })).rejects.toThrow(/OUTLOOK_CONSENT_REQUIRED/);
  expect(await connection()).toMatchObject({ outlookTenantId: tenantId, revision: 2 });
});

test("a credentialed legacy connection with no tenant proof requires new consent", async () => {
  const f = await fixture("");
  const { stateHash } = await f.begin();
  await f.finish(await f.finishArgs(stateHash));
  await f.t.run(async ({ db }) => {
    const legacy = (await db.query("integrationConnections").unique())!;
    await db.patch(legacy._id, { outlookTenantId: undefined });
  });
  await expect(f.owner.mutation(anyApi.outlookAuthorization.start, { ...f.args, expectedRevision: 2,
    operationId: crypto.randomUUID() })).rejects.toThrow(/OUTLOOK_CONSENT_REQUIRED/);
  expect(await f.t.run(({ db }) => db.query("outlookAuthorizationAttempts").collect())).toEqual([]);
  expect(await f.t.run(({ db }) => db.query("integrationSecrets").collect())).toHaveLength(1);
});

test.each(["tenant", "superseded", "wider-scope", "other-account", "disconnect"] as const)(
  "a changed %s prevents Outlook credential installation after claim", async condition => {
    const f = await fixture();
    const { stateHash } = await f.begin();
    const grant = await f.finishArgs(stateHash);
    if (condition === "tenant") vi.stubEnv("KLAXON_OUTLOOK_TENANT_ID", "46d09735-277c-4af6-b256-b3ccf0f8a4c1");
    if (condition === "superseded") await f.start(crypto.randomUUID());
    if (condition === "wider-scope") grant.grantedScopes.push("Calendars.ReadWrite");
    if (condition === "other-account") grant.accountId = "different";
    if (condition === "disconnect") {
      await f.owner.mutation(anyApi.connections.disconnect, { ...f.args, operationId: crypto.randomUUID() });
      expect(await f.t.run(({ db }) => db.query("outlookAuthorizationAttempts").collect())).toEqual([]);
    }
    await expect(f.finish(grant)).rejects.toThrow();
    expect(await f.t.run(({ db }) => db.query("integrationSecrets").collect())).toEqual([]);
  });
