// check-stage runs these registered functions against an in-memory disposable schema.
import { registerCore } from "@convex-dev/auth/test";
import { registerUsername } from "@convex-dev/auth/components/username/test";
import { anyApi, defineSchema, mutationGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { components } from "./convex/_generated/api";
import { ensurePersonalWorkspace } from "./convex/model/access";
import schema from "./convex/schema";

// The session subject stands in for the synthetic owner. No sign-in or network is needed.
vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async ctx => (await ctx.auth.getUserIdentity())?.subject,
}));

const op = anyApi.dotOperator;
const label = "Dot disposable task fixture";
const scopes = ["tasks:read", "tasks:write"];
const tokenHash = "ab".repeat(32);
const principal = { issuer: "https://fixture.example", subject: "klaxon-dot-fixture", clientId: "test" };
afterEach(() => vi.unstubAllEnvs());

async function setup(count = 2) {
  const t = convexTest({ schema, modules: import.meta.glob("./convex/**/*.ts") });
  registerCore(t, "auth");
  registerUsername(t, "authUsername");
  // The operator needs the password component's success receipt, not a usable password.
  t.registerComponent("authPassword", defineSchema({}), {
    "./_generated/server.ts": () => ({}),
    "./public.ts": () => ({ _internal_dangerous_setPassword: mutationGeneric(async () => ({ success: true })) }),
  });
  const username = "dot-owner-" + crypto.randomUUID();
  const { userId, workspace } = await t.run(async ctx => {
    const userId = await ctx.db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(ctx.db, userId);
    await ctx.db.insert("dotOperatorState", { userId });
    expect((await ctx.runMutation(components.authUsername.public.setUsername, { userId, username })).success).toBe(true);
    for (let i = 0; i < count; i++) {
      await ctx.db.insert("agentCredentials", { publicId: crypto.randomUUID(), label, scopes, workspaceId: workspace._id,
        userId, tokenHash: String(i + 1).repeat(64), expiresAt: Date.now() + 600_000, revokedAt: 10 + i,
        revision: 2, createdAt: 1, updatedAt: 10 + i });
    }
    return { workspace, userId };
  });
  const rows = () => t.run(({ db }) => db.query("agentCredentials").collect());
  const original = await rows();
  const owner = t.withIdentity({ subject: userId });
  const args = { workspaceId: workspace._id, label, scopes, expiresAt: Date.now() + 600_000, tokenHash };
  const issue = (hash = tokenHash) => owner.mutation(anyApi.agentCredentials.issue, { ...args, tokenHash: hash });
  const recover = () => t.mutation(op.recoverBeforeConsent, { password: "7".repeat(64), tokenHash });
  return { t, rows, original, userId, workspace, username, issue, recover };
}

async function completeTaskCheck(h, current) {
  vi.stubEnv("KLAXON_OAUTH_BINDINGS", JSON.stringify([{ ...principal, workspacePublicId: h.workspace.publicId, credentialPublicId: current.publicId }]));
  await h.t.withIdentity({ subject: h.userId }).mutation(anyApi.agentCredentials.bindOAuth,
    { workspaceId: h.workspace._id, publicId: current.publicId, expectedPrincipal: principal });
  const taskPublicId = crypto.randomUUID(), createOperationId = crypto.randomUUID(), updateOperationId = crypto.randomUUID();
  const inspect = (updated, revoked) => h.t.query(op.inspect, { workspaceId: h.workspace._id, userId: h.userId,
    credentialPublicId: current.publicId, taskPublicId, title: updated ? "Renamed" : "Synthetic", updated, revoked,
    clientId: principal.clientId, issuer: principal.issuer, createOperationId, updateOperationId });
  expect((await inspect(false, false)).tasks).toBe(0);
  const common = { workspacePublicId: h.workspace.publicId, publicId: taskPublicId, reason: "Synthetic rehearsal", origin: "mcp",
    verifiedOAuth: { ...principal, scopes, expiresAt: Date.now() + 60_000 } };
  const create = { ...common, operationId: createOperationId, task: { title: "Synthetic", status: "ready" } };
  const receipt = await h.t.mutation(anyApi.agentTasks.create, create);
  await h.t.mutation(anyApi.agentTasks.update, { ...common, operationId: updateOperationId, expectedRevision: 1, patch: { title: "Renamed" } });
  expect(await h.t.mutation(anyApi.agentTasks.create, create)).toEqual(receipt);
  expect(await inspect(true, false)).toMatchObject({ tasks: 1, revision: 2, activityEvents: 2, agentUpdates: 1 });
  return { inspect, create };
}

test.each([1, 2])("recover from %i retired records and preserve the complete history through teardown", async count => {
  const h = await setup(count);
  expect(await h.recover()).toEqual({ userId: h.userId, username: h.username });
  await expect(h.recover()).rejects.toThrow();
  await expect(h.issue("ac".repeat(32))).rejects.toThrow();
  const current = await h.issue();
  expect((await h.issue()).publicId).toBe(current.publicId);
  await expect(h.issue("ac".repeat(32))).rejects.toThrow();
  const active = await h.rows();
  expect(active.slice(0, count)).toEqual(h.original);
  expect(active.filter(row => row.revokedAt === undefined).map(row => row.publicId)).toEqual([current.publicId]);
  for (const old of h.original) {
    await expect(h.t.mutation(anyApi.agentCredentials.openMcpRequest, { tokenHash: old.tokenHash }))
      .rejects.toThrow(/AGENT_UNAUTHORIZED/);
  }
  const { inspect, create } = await completeTaskCheck(h, current);
  const ledger = () => h.t.run(async ({ db }) => [await db.query("activityEvents").collect(), await db.query("operationReceipts").collect()]);
  const audit = await ledger();
  await h.t.mutation(op.retire, {});
  expect((await inspect(true, true)).revoked).toBe(true);
  await expect(h.t.mutation(anyApi.agentTasks.create, create)).rejects.toThrow(/AGENT_UNAUTHORIZED/);
  const retired = await h.rows();
  expect(retired).toHaveLength(count + 1);
  expect(retired.slice(0, count)).toEqual(h.original);
  expect(retired[count].revokedAt).toBeTypeOf("number");
  await h.t.mutation(op.retire, {});
  expect(await h.rows()).toEqual(retired);
  expect(await ledger()).toEqual(audit);
  if (count === 2) await expect(h.recover()).rejects.toThrow();
});

test("an unchanged grant count cannot substitute a different retired record after reservation", async () => {
  const h = await setup();
  await h.recover();
  const { _id, _creationTime, ...old } = h.original[0];
  await h.t.run(async ({ db }) => {
    await db.delete(_id);
    await db.insert("agentCredentials", old);
  });
  const changed = await h.rows();
  await expect(h.issue()).rejects.toThrow();
  expect(await h.rows()).toEqual(changed);
});

test("issuance refuses a retired record added after the reservation", async () => {
  const h = await setup(1);
  await h.recover();
  const { _id, _creationTime, ...old } = h.original[0];
  await h.t.run(({ db }) => db.insert("agentCredentials", { ...old, publicId: crypto.randomUUID(), tokenHash: "ad".repeat(32) }));
  const changed = await h.rows();
  await expect(h.issue()).rejects.toThrow();
  expect(await h.rows()).toEqual(changed);
});

test("audit detects a historical revocation changing after issuance and teardown can still revoke the replacement", async () => {
  const h = await setup();
  await h.recover();
  const { inspect } = await completeTaskCheck(h, await h.issue());
  await h.t.run(({ db }) => db.patch(h.original[0]._id, { revokedAt: 555 }));
  await expect(inspect(true, false)).rejects.toThrow(/staged data/);
  const before = await h.rows();
  await h.t.mutation(op.retire, {});
  const after = await h.rows();
  expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
  expect(after[2].revokedAt).toBeTypeOf("number");
  await expect(inspect(true, true)).rejects.toThrow(/staged data/);
});

test.each(["operation", "actor", "revision", "task"])("audit refuses a receipt with mismatched %s", async field => {
  const h = await setup();
  await h.recover();
  const { inspect } = await completeTaskCheck(h, await h.issue());
  await h.t.run(async ({ db }) => {
    const receipt = await db.query("operationReceipts").first();
    if (field === "operation") await db.patch(receipt._id, { operationId: crypto.randomUUID() });
    if (field === "actor") await db.patch(receipt._id, { actor: { kind: "agent", credentialId: h.original[0]._id } });
    if (field === "revision") await db.patch(receipt._id, { result: { ...receipt.result, revision: 99 } });
    if (field === "task") await db.patch(receipt._id, { result: { ...receipt.result, targetPublicId: "other" } });
  });
  await expect(inspect(true, false)).rejects.toThrow(/audit trail/);
});

test("replacements require reconciliation even when an owner can call issuance directly", async () => {
  const h = await setup();
  await expect(h.issue()).rejects.toThrow();
  expect(await h.rows()).toEqual(h.original);
});

test("an interrupted reservation can be retired; a new consent row then blocks the reserved insertion", async () => {
  const h = await setup();
  await h.recover();
  await h.t.mutation(op.retire, {});
  await expect(h.issue()).rejects.toThrow(/issuance refused/);
  await h.recover();
  await h.t.run(({ db }) => db.insert("dotOAuthFamilies", { expiresAt: 1 }));
  await expect(h.issue()).rejects.toThrow(/unused fixture/);
  expect(await h.rows()).toEqual(h.original);
});

test("an empty fixture issues its first grant and rejects a second active one", async () => {
  const h = await setup(0);
  await expect(h.recover()).rejects.toThrow(/recovery refused/);
  await h.issue();
  await expect(h.issue("ac".repeat(32))).rejects.toThrow(/retired historical grants/);
  expect(await h.rows()).toHaveLength(1);
});

test("an additional membership appearing after recovery prevents the reserved write", async () => {
  const h = await setup();
  await h.recover();
  await h.t.run(async ({ db }) => db.insert("memberships", { userId: await db.insert("users", {}), workspaceId: h.workspace._id,
    role: "reader", publicId: "unexpected-member", revision: 1, createdAt: 1, updatedAt: 1 }));
  await expect(h.issue()).rejects.toThrow();
  expect(await h.rows()).toEqual(h.original);
});

test("retirement refuses three records if a historical grant is active or there is a fourth record", async () => {
  for (const count of [3, 4]) {
    const h = await setup(count);
    if (count === 3) await h.t.run(({ db }) => db.patch(h.original[0]._id, { revokedAt: undefined }));
    const before = await h.rows();
    await expect(h.t.mutation(op.retire, {})).rejects.toThrow(/Refusing to retire/);
    expect(await h.rows()).toEqual(before);
  }
});

test.each(["active", "scope", "owner", "workspace", "label", "task", "consent", "fourth"])(
  "recovery rejects unreconciled state (%s) without touching the grants", async problem => {
    const h = await setup(problem === "fourth" ? 3 : 2);
    const id = h.original[0]._id;
    await h.t.run(async ({ db }) => {
      if (problem === "active") await db.patch(id, { revokedAt: undefined });
      if (problem === "scope") await db.patch(id, { scopes: ["tasks:read"] });
      if (problem === "label") await db.patch(id, { label: "Other" });
      if (problem === "owner") await db.patch(id, { userId: await db.insert("users", {}) });
      if (problem === "workspace") {
        const other = await db.insert("workspaces", { ownerId: h.userId, name: "Other", publicId: "other", revision: 1, createdAt: 1, updatedAt: 1 });
        await db.patch(id, { workspaceId: other });
      }
      if (problem === "task") await db.insert("tasks", { workspaceId: h.workspace._id, publicId: "task", title: "Task",
        status: "ready", priority: "none", rank: 1, createdAt: 1, updatedAt: 1, revision: 1 });
      if (problem === "consent") await db.insert("dotOAuthFamilies", { expiresAt: 1 });
    });
    const before = await h.rows();
    await expect(h.recover()).rejects.toThrow();
    await expect(h.issue()).rejects.toThrow();
    expect(await h.rows()).toEqual(before);
  });
