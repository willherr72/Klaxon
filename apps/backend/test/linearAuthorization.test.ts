import { anyApi } from "convex/server";
import { base64url } from "jose";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { afterEach, expect, test, vi } from "vitest";
import { providerTitleDigest } from "../convex/model/connectionPolicy";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  vi.stubEnv("KLAXON_LINEAR_CLIENT_ID", "synthetic-client");
  vi.stubEnv("KLAXON_LINEAR_CLIENT_SECRET", "synthetic-client-secret");
  const redirectUri = "http://127.0.0.1:3241/integrations/linear/callback";
  vi.stubEnv("KLAXON_LINEAR_REDIRECT_URI", redirectUri);
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/linearAuthorization.ts": () => import("../convex/linearAuthorization"),
  } });
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "test-workspace");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "linear", provider: "linear", accountId: "viewer", requestedScopes: ["read"], scopeIds: ["team-a"],
      metadataPolicy: "minimal", state: "reauthorization_required" });
    return { workspaceId, userId, connectionId };
  });
  const owner = t.withIdentity({ subject: ids.userId });
  const args = { workspaceId: ids.workspaceId, publicId: "linear", expectedRevision: 1, operationId: crypto.randomUUID() };
  const start = (patch: Partial<typeof args> = {}) => owner.mutation(anyApi.linearAuthorization.start, { ...args, ...patch });
  async function begin() {
    const url = new URL((await start()).authorizationUrl);
    return { url, stateHash: await providerTitleDigest(url.searchParams.get("state")!) };
  }
  const claim = (stateHash: string) => t.mutation(anyApi.linearAuthorization.claim, { stateHash });
  async function finishArgs(stateHash: string) {
    const claimed = await claim(stateHash);
    const tokens = { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" };
    const envelope = await sealProviderTokens(claimed.binding, claimed.expectedSecretRevision + 1, tokens);
    return { stateHash, accountId: "viewer", grantedScopes: ["read"], ...envelope };
  }
  const finish = (values: Awaited<ReturnType<typeof finishArgs>>) => t.mutation(anyApi.linearAuthorization.finish, values);
  return { t, ...ids, owner, args, start, begin, claim, finishArgs, finish, redirectUri };
}

test("an owner can resume the pending read-only handoff and install one sealed credential", async () => {
  const f = await fixture();
  const { url, stateHash } = await f.begin();
  expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
  expect(url.searchParams.get("scope")).toBe("read");
  expect(url.searchParams.get("redirect_uri")).toBe(f.redirectUri);
  expect((await f.start()).authorizationUrl).toBe(url.href);
  const claimed = await f.claim(stateHash);
  const { linearVerifier } = await import("../convex/model/linearAuthorizationProof");
  const verifier = await linearVerifier(claimed.nonce);
  const challenge = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  expect(url.searchParams.get("code_challenge")).toBe(challenge);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const saved = await f.t.run(async ({ db }) => JSON.stringify([await db.query("linearAuthorizationAttempts").collect(),
    await db.query("operationReceipts").collect(), await db.query("activityEvents").collect()]));
  expect(saved).not.toContain(url.searchParams.get("state")!);
  expect(saved).not.toContain(verifier);
  expect(saved).not.toContain("synthetic-client-secret");
  await expect(f.claim(stateHash)).rejects.toThrow();
  await expect(f.start()).rejects.toThrow();
  const tokens = { accessToken: "synthetic-access" };
  const envelope = await sealProviderTokens(claimed.binding, 1, tokens);
  const args = { stateHash, accountId: "viewer", grantedScopes: ["read"], ...envelope };
  await f.finish(args);
  await expect(f.finish(args)).rejects.toThrow();
  const rows = await f.t.run(async ({ db }) => ({ row: await db.get(f.connectionId),
    secrets: await db.query("integrationSecrets").collect(), attempts: await db.query("linearAuthorizationAttempts").collect() }));
  expect(rows.attempts).toHaveLength(0);
  expect(rows.secrets).toHaveLength(1);
  expect(rows.row).toMatchObject({ state: "active", revision: 2, scopeIds: ["team-a"], grantedScopes: ["read"] });
  expect(await openProviderTokens(rows.row!, 1, rows.secrets[0])).toEqual(tokens);
});

test("a later start supersedes an in-flight claim and old start replay cannot displace it", async () => {
  const f = await fixture();
  const { stateHash } = await f.begin();
  const oldFinish = await f.finishArgs(stateHash);
  const newer = { operationId: crypto.randomUUID() };
  const next = await f.start(newer);
  await expect(f.finish(oldFinish)).rejects.toThrow();
  await expect(f.start()).rejects.toThrow();
  expect(await f.start(newer)).toEqual(next);
  expect(await f.t.run(({ db }) => db.query("integrationSecrets").collect())).toHaveLength(0);
});

test("an existing Linear attempt completes with its original state and verifier after the schema upgrade", async () => {
  const f = await fixture();
  // Fixed vectors from the pre-upgrade HMAC format and the synthetic fixture key.
  const nonce = "196ef127-c2be-4ce6-bc1a-462f356e303f";
  const stateHash = "3aaded5129a308074c15015804f31087bae2c834088de52a4de6e350a4d30f75";
  await f.t.run(({ db }) => db.insert("linearAuthorizationAttempts", {
    connectionId: f.connectionId, workspaceId: f.workspaceId, userId: f.userId, connectionRevision: 1,
    secretRevision: 0, operationId: f.args.operationId, nonce, stateHash, expiresAt: Date.now() + 60_000,
    clientId: "synthetic-client", redirectUri: f.redirectUri,
  }));
  const claimed = await f.claim(stateHash);
  expect(claimed).not.toHaveProperty("tenantId");
  const { linearVerifier } = await import("../convex/model/linearAuthorizationProof");
  expect(await linearVerifier(claimed.nonce)).toBe("tqlNF0I_UdaCryjRV44BtWe0DABmbXmUEFhBIbFMNtA");
  const envelope = await sealProviderTokens(claimed.binding, 1, { accessToken: "fixture-upgraded" });
  await f.finish({ stateHash, accountId: "viewer", grantedScopes: ["read"], ...envelope });
  expect(await f.t.run(({ db }) => db.get(f.connectionId))).toMatchObject({ state: "active", revision: 2 });
});

test.each(["pause", "revision", "owner", "scope", "account", "expiry", "config"] as const)(
  "withdrawn or changed authority prevents installation after exchange: %s", async condition => {
    const f = await fixture();
    const { stateHash } = await f.begin();
    const args = await f.finishArgs(stateHash);
    if (condition === "pause") await f.t.run(({ db }) => db.patch(f.connectionId, { state: "paused" }));
    if (condition === "revision") await f.t.run(({ db }) => db.patch(f.connectionId, { revision: 2, scopeIds: ["team-b"] }));
    if (condition === "owner") await f.t.run(async ({ db }) => db.delete((await db.query("memberships").first())!._id));
    if (condition === "scope") args.grantedScopes = ["read", "write"];
    if (condition === "account") args.accountId = "other";
    if (condition === "expiry") await f.t.run(async ({ db }) =>
      db.patch((await db.query("linearAuthorizationAttempts").first())!._id, { expiresAt: Date.now() }));
    if (condition === "config") vi.stubEnv("KLAXON_LINEAR_CLIENT_ID", "replacement");
    await expect(f.finish(args)).rejects.toThrow();
    expect(await f.t.run(({ db }) => db.query("integrationSecrets").collect())).toHaveLength(0);
  });

test("a reader, stale consent, or missing configuration cannot start an attempt", async () => {
  const f = await fixture();
  const readerId = await f.t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    await db.insert("memberships", { ...recordVersion, workspaceId: f.workspaceId, userId, publicId: "reader", role: "reader" });
    return userId;
  });
  await expect(f.t.withIdentity({ subject: readerId }).mutation(anyApi.linearAuthorization.start, f.args)).rejects.toThrow();
  await expect(f.start({ expectedRevision: 2 })).rejects.toThrow(/REVISION_CONFLICT/);
  vi.stubEnv("KLAXON_LINEAR_CLIENT_SECRET", undefined);
  await expect(f.start()).rejects.toThrow();
  expect(await f.t.run(({ db }) => db.query("linearAuthorizationAttempts").collect())).toHaveLength(0);
});

test("disconnect erases a pending exchange and keeps a late result from installing", async () => {
  const f = await fixture();
  const { stateHash } = await f.begin();
  const grant = await f.finishArgs(stateHash);
  await f.owner.mutation(anyApi.connections.disconnect, { ...f.args, operationId: crypto.randomUUID() });
  expect(await f.t.run(({ db }) => db.query("linearAuthorizationAttempts").collect())).toHaveLength(0);
  await expect(f.finish(grant)).rejects.toThrow();
  expect(await f.t.run(({ db }) => db.query("integrationSecrets").collect())).toHaveLength(0);
});
