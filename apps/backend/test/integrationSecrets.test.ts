import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";

afterEach(() => vi.unstubAllEnvs());

test("only the verified installation binding survives encryption with its consented GitHub connection", async () => {
  const { row } = await setup();
  const github = { ...row, provider: "github" as const, accountId: "24", scopeIds: ["Example/First", "Example/Second"],
    requestedScopes: ["pull_requests:read"] };
  const proof = { appId: "17", clientId: "Iv-fixture", installationId: "24", userId: 72, login: "owner_fixture",
    repositories: [{ name: "example/first", id: 88 }, { name: "example/second", id: 99 }] };
  const token = { accessToken: "fixture-installation-token", expiresAt: 123, githubInstallation: proof };
  const encrypted = await sealProviderTokens(github, 2, token);
  expect(Object.keys(encrypted).sort()).toEqual(["iv", "sealed"]);
  expect(await openProviderTokens(github, 2, encrypted)).toEqual(token);
  for (const change of [{ installationId: "25" }, { userId: 0 }, { login: "bad/path" },
    { repositories: [proof.repositories[0]] }, { repositories: [proof.repositories[0], { name: "example/second", id: 88 }] },
    { repositories: [proof.repositories[0], { name: "example/first", id: 99 }] }]) {
    await expect(sealProviderTokens(github, 2, { ...token, githubInstallation: { ...proof, ...change } })).rejects.toThrow();
  }
  await expect(sealProviderTokens(row, 2, token)).rejects.toThrow();
  await expect(sealProviderTokens({ ...github, scopeIds: ["example/key"] }, 2,
    { ...token, githubInstallation: { ...proof, repositories: [{ name: "example/Key", id: 88 }] } })).rejects.toThrow();
  await expect(sealProviderTokens(github, 2, { ...token, refreshToken: "unexpected-user-bearer" })).rejects.toThrow();
  const old = { accessToken: "older-installation", expiresAt: 123 };
  expect(await openProviderTokens(github, 1, await sealProviderTokens(github, 1, old))).toEqual(old);
});

async function setup() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
  } });
  const row = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, userId);
    const id = await db.insert("integrationConnections", { workspaceId: workspace._id, userId,
      publicId: "test-connection", accountId: "account-a", provider: "linear", scopeIds: ["team-1"],
      requestedScopes: ["read"], state: "reauthorization_required", revision: 1, createdAt: 1, updatedAt: 1 });
    return (await db.get(id))!;
  });
  const tokens = { accessToken: "inert-access-value", refreshToken: "inert-refresh-value", expiresAt: 2_000_000_000_000 };
  const envelope = await sealProviderTokens(row, 1, tokens);
  const args = { workspaceId: row.workspaceId, connectionId: row._id, expectedConnectionRevision: 1,
    expectedSecretRevision: 0, provider: row.provider, accountId: row.accountId, grantedScopes: ["read"], ...envelope };
  return { t, row, tokens, envelope, args };
}

test("only sealed material is persisted; lost acknowledgment and subsequent refresh are revision safe", async () => {
  const { t, row, tokens, args } = await setup();
  const save = (input: typeof args) => t.mutation(anyApi.integrationSecrets.store, input);
  expect(await save(args)).toEqual({ connectionRevision: 2, secretRevision: 1 });
  expect(await save(args)).toEqual({ connectionRevision: 2, secretRevision: 1 });
  const access = { workspaceId: row.workspaceId, connectionId: row._id, expectedConnectionRevision: 2 };
  const stored = await t.query(anyApi.integrationSecrets.readSealed, access);
  expect(await openProviderTokens(row, 1, stored)).toEqual(tokens);
  expect(JSON.stringify(await t.run(({ db }) => db.query("integrationSecrets").collect()))).not.toContain("inert-");
  const next = await sealProviderTokens(row, 2, { ...tokens, accessToken: "rotated" });
  expect(await save({ ...args, ...next, expectedConnectionRevision: 2, expectedSecretRevision: 1 }))
    .toEqual({ connectionRevision: 3, secretRevision: 2 });
  await expect(save(args)).rejects.toThrow();
  await expect(t.query(anyApi.integrationSecrets.readSealed, access)).rejects.toThrow();
});

test("wrong account, permissions, key, and substituted ciphertext leave pending consent untouched", async () => {
  const { t, row, tokens, args } = await setup();
  for (const changed of [
    { accountId: "different" }, { provider: "outlook" }, { grantedScopes: ["read", "write"] },
    { grantedScopes: [] }, { grantedScopes: ["read", "read"] },
    await sealProviderTokens({ ...row, accountId: "other" }, 1, tokens),
    await sealProviderTokens({ ...row, scopeIds: [] }, 1, tokens), await sealProviderTokens(row, 2, tokens),
  ]) await expect(t.mutation(anyApi.integrationSecrets.store, { ...args, ...changed })).rejects.toThrow();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", undefined);
  await expect(t.mutation(anyApi.integrationSecrets.store, args)).rejects.toThrow();
  expect(await t.run(({ db }) => db.get(row._id))).toEqual(row);
  expect(await t.run(({ db }) => db.query("integrationSecrets").first())).toBeNull();
});

test("paused, disconnected, and removed-owner connections deny secret access", async () => {
  const { t, row, args } = await setup();
  await t.mutation(anyApi.integrationSecrets.store, args);
  const read = () => t.query(anyApi.integrationSecrets.readSealed, {
    workspaceId: row.workspaceId, connectionId: row._id, expectedConnectionRevision: 2 });
  for (const state of ["paused", "disconnected", "reauthorization_required"] as const) {
    await t.run(({ db }) => db.patch(row._id, { state }));
    await expect(read()).rejects.toThrow();
    await expect(t.mutation(anyApi.integrationSecrets.store, args)).rejects.toThrow();
  }
  await t.run(async ({ db }) => {
    await db.patch(row._id, { state: "active" });
    await db.delete((await db.query("memberships").unique())!._id);
  });
  await expect(read()).rejects.toThrow();
  await expect(t.mutation(anyApi.integrationSecrets.store, args)).rejects.toThrow();
});
