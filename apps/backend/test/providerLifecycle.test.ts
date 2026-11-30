import { api, internal } from "../convex/_generated/api";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { sealProviderTokens } from "../convex/model/providerTokens";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => vi.unstubAllEnvs());

test("a consented import survives as a local task after its credentials, mirror and cursor are retired", async () => {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.js": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/backups.ts": () => import("../convex/backups"),
  } });
  const { workspaceId, userId } = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    return { userId, workspaceId: (await ensurePersonalWorkspace(db, userId))._id };
  });
  const owner = t.withIdentity({ subject: userId });
  const consent = await owner.mutation(api.connections.consent, { workspaceId, operationId: crypto.randomUUID(),
    provider: "linear", accountId: "fixture-viewer", scopeIds: ["fixture-team"], requestedScopes: ["read"] });
  const row = (await t.run(({ db }) => db.query("integrationConnections").unique()))!;
  const address = { workspaceId, connectionId: row._id };
  const versioned = (expectedRevision: number) => ({ workspaceId, publicId: consent.targetPublicId,
    operationId: crypto.randomUUID(), expectedRevision });
  const page = { ...address, expectedConnectionRevision: 2, expectedCheckpointRevision: 0, viewerId: row.accountId,
    teamId: "fixture-team", cursor: "fixture-private-cursor", changes: [{ kind: "issue" as const, issueId: "sample", teamId: "fixture-team",
      sourceUpdatedAt: 1, assigneeId: row.accountId, active: true, identifier: "EX-1", title: "Synthetic repair", state: "Open" }] };
  await expect(t.mutation(internal.linearSync.applyPage, page)).rejects.toThrow();
  const sealed = await sealProviderTokens(row, 1, { accessToken: "fixture-private-token" });
  await t.mutation(internal.integrationSecrets.store, { ...address, expectedConnectionRevision: 1, expectedSecretRevision: 0,
    provider: row.provider, accountId: row.accountId, grantedScopes: ["read"], ...sealed });
  await t.mutation(internal.linearSync.applyPage, page);
  const backup = await owner.query(api.backups.exportWorkspace, { workspaceId });
  expect(backup.archive).toContain("Synthetic repair");
  for (const privateValue of [row.accountId, page.cursor, "fixture-private-token", sealed.sealed]) {
    expect(backup.archive).not.toContain(privateValue);
  }
  const task = (await t.run(({ db }) => db.query("tasks").unique()))!;
  const preferences = await t.run(({ db }) => db.insert("preferences", { workspaceId, userId, publicId: "test-preferences",
    createdAt: 1, updatedAt: 1, revision: 1, timezone: "UTC", workHours: [],
    autonomyPolicy: { planApplication: "automatic", lockManuallyMovedBlocks: true },
    notificationSettings: { enabled: false, native: false, webPush: false },
    importFilters: [{ provider: "linear", connectionId: row._id, excludedObjectIds: ["sample-private-exclusion"] },
      { provider: "linear", assignedOnly: true }] }));
  const pause = versioned(2);
  const receipt = await owner.mutation(api.connections.pause, pause);
  expect(await owner.mutation(api.connections.pause, pause)).toEqual(receipt);
  await expect(t.mutation(internal.linearSync.applyPage, { ...page, expectedConnectionRevision: 3, expectedCheckpointRevision: 1 }))
    .rejects.toThrow();
  await owner.mutation(api.connections.resume, versioned(3));
  const checkpoint = (await t.run(({ db }) => db.query("syncCheckpoints").unique()))!;
  await t.run(({ db }) => db.patch(checkpoint._id, { consecutiveFailures: 5, lastError: { code: "rate_limited" },
    lastErrorAt: 1, retryAt: Date.now() + 600_000 }));
  const pageArgs = { workspaceId, publicId: consent.targetPublicId, paginationOpts: { numItems: 10, cursor: null } };
  const view = await owner.query(api.connections.checkpoints, pageArgs);
  expect(view.page).toMatchObject([{ publicId: checkpoint.publicId, state: "exhausted", hasError: true }]);
  expect(JSON.stringify(view.page)).not.toMatch(/fixture-team|fixture-private-cursor/);
  const retry = { ...versioned(4), checkpointPublicId: checkpoint.publicId, expectedCheckpointRevision: checkpoint.revision };
  await expect(owner.mutation(api.connections.retry, retry)).rejects.toThrow(/SYNC_DEFERRED/);
  await t.run(({ db }) => db.patch(checkpoint._id, { retryAt: 1 }));
  const reset = await owner.mutation(api.connections.retry, retry);
  expect(await owner.mutation(api.connections.retry, retry)).toEqual(reset);
  expect((await owner.query(api.connections.checkpoints, pageArgs)).page).toMatchObject([{ state: "ready" }]);
  expect((await t.run(({ db }) => db.get(checkpoint._id)))?.cursor).toBe(page.cursor);
  await owner.mutation(api.connections.disconnect, versioned(5));
  expect(await t.run(({ db }) => db.query("integrationSecrets").unique())).toBeNull();
  await owner.mutation(api.connections.purgePage, versioned(6));
  const after = await t.run(async ({ db }) => ({ task: await db.get(task._id), link: await db.query("externalLinks").first(),
    version: await db.query("linearIssueVersions").first(), stream: await db.query("syncCheckpoints").first() }));
  expect(after).toMatchObject({ task: { publicId: task.publicId, title: "Imported task", source: { kind: "manual" } },
    link: null, version: null, stream: null });
  expect(await t.run(({ db }) => db.get(preferences))).toMatchObject({ revision: 2,
    importFilters: [{ provider: "linear", assignedOnly: true }] });
});
