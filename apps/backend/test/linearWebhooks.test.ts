import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { readBackup } from "../convex/model/backupStore";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: {auth: {getUserIdentity(): Promise<{subject: string} | null>}}) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => vi.unstubAllEnvs());
const hooks = anyApi.linearWebhooks;
const webhookId = "01234567-89ab-4cde-8123-456789abcdef";
const organizationId = "abcd1234-89ab-4cde-8123-456789abcdef";
const signingSecret = "synthetic-linear-webhook-secret";
const callbackUrl = "https://isolated.example/integrations/linear/webhook";

async function fixture() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  vi.stubEnv("CONVEX_SITE_URL", "https://isolated.example");
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/linearWebhooks.ts": () => import("../convex/linearWebhooks"),
    "../convex/connections.ts": () => import("../convex/connections"),
  } });
  const createOwner = async () => {
    const row = await t.run(async ({ db }) => {
      const userId = await db.insert("users", {});
      const workspace = await ensurePersonalWorkspace(db, userId);
      const publicId = crypto.randomUUID();
      const connectionId = await db.insert("integrationConnections", { workspaceId: workspace._id, userId, publicId,
        provider: "linear", accountId: "viewer", scopeIds: ["team"], requestedScopes: ["read"], grantedScopes: ["read"],
        state: "active", revision: 2, createdAt: 1, updatedAt: 2 });
      const secretRef = await db.insert("integrationSecrets", { connectionId, iv: "synthetic-iv", sealed: "synthetic-oauth", revision: 1 });
      await db.patch(connectionId, { secretRef });
      return { userId, connectionId, workspace, target: { publicId, workspaceId: workspace._id } };
    });
    const owner = t.withIdentity({ subject: row.userId });
    const write = { ...row.target, expectedRevision: 2, expectedHookRevision: 0, operationId: crypto.randomUUID() };
    return { ...row, owner, write, registration: { ...write, webhookId, organizationId, signingSecret } };
  };
  return { t, a: await createOwner(), b: await createOwner() };
}

test("only the owning member can register, retry, inspect and remove the encrypted webhook", async () => {
  const { t, a, b } = await fixture();
  expect(await a.owner.query(hooks.status, a.target)).toEqual({ callbackUrl, revision: 0, enabled: false });
  await expect(b.owner.action(hooks.register, a.registration)).rejects.toThrow();
  await expect(b.owner.query(hooks.status, a.target)).rejects.toThrow();
  await expect(t.action(hooks.register, a.registration)).rejects.toThrow();
  const saved = await a.owner.action(hooks.register, a.registration);
  expect(await a.owner.action(hooks.register, a.registration)).toEqual(saved);
  await expect(a.owner.action(hooks.register, { ...a.registration, signingSecret: signingSecret + "-changed" }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  expect(await a.owner.query(hooks.status, a.target)).toEqual({ callbackUrl, enabled: true, revision: 1, webhookId, organizationId });
  const lookup = await t.query(hooks.lookup, { webhookId });
  const { openLinearWebhookSecret, requireCurrentLinearWebhook } = await import("../convex/model/linearWebhookBinding");
  expect(await openLinearWebhookSecret(lookup)).toBe(signingSecret);
  for (const change of [{ userId: b.userId }, { workspaceId: b.workspace._id }, { connectionId: b.connectionId },
    { webhookId: crypto.randomUUID() }, { organizationId: crypto.randomUUID() }, { hookRevision: 2 }]) {
    await expect(openLinearWebhookSecret({ ...lookup, proof: { ...lookup.proof, ...change } })).rejects.toThrow();
  }
  const audit = await t.run(async ({ db }) => [await db.query("operationReceipts").collect(), await db.query("activityEvents").collect(),
    await readBackup(db, a.workspace)]);
  expect(JSON.stringify([saved, lookup, audit])).not.toContain(signingSecret);
  for (const privateValue of [webhookId, organizationId, lookup.sealed, lookup.iv]) expect(JSON.stringify(audit)).not.toContain(privateValue);

  const remove = { ...a.write, operationId: crypto.randomUUID(), expectedHookRevision: 1 };
  await expect(a.owner.mutation(hooks.remove, { ...remove, expectedRevision: 1 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(a.owner.mutation(hooks.remove, { ...remove, expectedHookRevision: 0 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(b.owner.mutation(hooks.remove, remove)).rejects.toThrow();
  const removed = await a.owner.mutation(hooks.remove, remove);
  expect(await a.owner.mutation(hooks.remove, remove)).toEqual(removed);
  expect(await a.owner.query(hooks.status, a.target)).toEqual({ callbackUrl, enabled: false, revision: 2 });
  expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
  expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, lookup.proof))).toBeNull();
  expect(await a.owner.action(hooks.register, a.registration)).toEqual(saved);
  expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
  await expect(b.owner.action(hooks.register, { ...b.registration, webhookId: webhookId.toUpperCase() })).rejects.toThrow(/IN_USE/);
});

test("the callback checks current membership and exact read consent, and returns only the eligible projection scope", async () => {
  const { t, a, b } = await fixture();
  await a.owner.action(hooks.register, a.registration);
  await t.run(async ({ db }) => {
    await db.patch(a.connectionId, { scopeIds: ["team", "team-2", "team-3"] });
    await db.insert("preferences", { userId: a.userId, workspaceId: a.workspace._id, publicId: "prefs", revision: 1,
      createdAt: 1, updatedAt: 1, timezone: "UTC", workHours: [], autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: false, webPush: false, native: false },
      importFilters: [{ provider: "linear", scopeIds: ["team", "team-2"], excludedObjectIds: ["global"] },
        { provider: "linear", connectionId: a.connectionId, scopeIds: ["team-2", "team-3"], excludedObjectIds: ["local"] },
        { provider: "linear", connectionId: b.connectionId, scopeIds: ["unrelated"] }] });
  });
  const lookup = await t.query(hooks.lookup, { webhookId });
  expect(lookup).toMatchObject({ accountId: "viewer", scopeIds: ["team-2"], excludedObjectIds: ["global", "local"] });
  const { requireCurrentLinearWebhook } = await import("../convex/model/linearWebhookBinding");
  const connection = (await t.run(({ db }) => db.get(a.connectionId)))!;
  for (const patch of [{ grantedScopes: ["read", "write"] }, { secretRef: undefined }, { scopeIds: ["*"] },
    { provider: "github" as const }, { userId: b.userId }]) {
    await t.run(({ db }) => db.patch(a.connectionId, patch));
    expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
    expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, lookup.proof))).toBeNull();
    await t.run(({ db }) => db.patch(a.connectionId, { grantedScopes: connection.grantedScopes, scopeIds: connection.scopeIds,
      secretRef: connection.secretRef, userId: connection.userId, provider: connection.provider }));
  }
  await t.run(async ({ db }) => {
    const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", a.workspace._id).eq("userId", a.userId)).unique();
    await db.delete(membership!._id);
  });
  expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
  expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, lookup.proof))).toBeNull();
  await expect(a.owner.query(hooks.status, a.target)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("invalid hook IDs, malformed secrets and stale revisions leave no claims or receipts", async () => {
  const { t, a } = await fixture();
  for (const patch of [{ webhookId: "?" }, { organizationId: "someone else's org" }, { signingSecret: "1234" },
    { signingSecret: signingSecret + "\n" }, { expectedHookRevision: -1 }, { expectedHookRevision: 1 }, { expectedRevision: 3 }]) {
    await expect(a.owner.action(hooks.register, { ...a.registration, ...patch })).rejects.toThrow();
  }
  expect(await t.run(({ db }) => db.query("linearWebhookClaims").collect())).toEqual([]);
  expect(await t.run(({ db }) => db.query("operationReceipts").collect())).toEqual([]);
});

test("replacing a hook fences old callbacks, disconnect erases its envelope and retains the routing claim", async () => {
  const { t, a, b } = await fixture();
  await a.owner.action(hooks.register, a.registration);
  await expect(b.owner.action(hooks.register, b.registration)).rejects.toThrow(/IN_USE/);
  const first = await t.query(hooks.lookup, { webhookId });
  const { requireCurrentLinearWebhook } = await import("../convex/model/linearWebhookBinding");
  const secondId = crypto.randomUUID();
  await a.owner.action(hooks.register, { ...a.registration, operationId: crypto.randomUUID(), expectedHookRevision: 1, webhookId: secondId });
  const second = await t.query(hooks.lookup, { webhookId: secondId });
  expect(second.proof.hookRevision).toBe(2);
  expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
  expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, first.proof))).toBeNull();
  expect((await t.run(ctx => requireCurrentLinearWebhook(ctx, second.proof)))?._id).toBe(a.connectionId);
  await a.owner.mutation(anyApi.connections.disconnect, { ...a.target, operationId: crypto.randomUUID(), expectedRevision: 2 });
  expect(await t.query(hooks.lookup, { webhookId: secondId })).toBeNull();
  expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, second.proof))).toBeNull();
  const claims = JSON.stringify(await t.run(({ db }) => db.query("linearWebhookClaims").collect()));
  for (const privateValue of [first.sealed, second.sealed, webhookId, secondId, organizationId]) expect(claims).not.toContain(privateValue);
  await expect(b.owner.action(hooks.register, { ...b.registration, webhookId: secondId })).rejects.toThrow(/IN_USE/);
});

test.each(["paused", "reauthorization_required"] as const)("a %s connection can remove its registration but cannot receive or enroll", async state => {
  const { t, a } = await fixture();
  await a.owner.action(hooks.register, a.registration);
  const lookup = await t.query(hooks.lookup, { webhookId });
  await t.run(({ db }) => db.patch(a.connectionId, { state, revision: 3 }));
  expect(await t.query(hooks.lookup, { webhookId })).toBeNull();
  const { requireCurrentLinearWebhook } = await import("../convex/model/linearWebhookBinding");
  expect(await t.run(ctx => requireCurrentLinearWebhook(ctx, lookup.proof))).toBeNull();
  await expect(a.owner.action(hooks.register, { ...a.registration, expectedRevision: 3, operationId: crypto.randomUUID(),
    expectedHookRevision: 1 })).rejects.toThrow(/UNAVAILABLE/);
  await a.owner.mutation(hooks.remove, { ...a.write, operationId: crypto.randomUUID(), expectedRevision: 3, expectedHookRevision: 1 });
  expect((await a.owner.query(hooks.status, a.target)).enabled).toBe(false);
});
