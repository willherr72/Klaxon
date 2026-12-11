import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{subject: string} | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connectionFilters.ts": () => import("../convex/connectionFilters"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
  } });
  const ids = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {}), readerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId,
      userId, provider: "linear", state: "active", accountId: "viewer", publicId: "linear",
      scopeIds: ["team-a", "team-b"], requestedScopes: ["read"], grantedScopes: ["read"] });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "inert", sealed: "inert" });
    await db.patch(connectionId, { secretRef });
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: readerId, role: "reader", publicId: "reader" });
    return { workspaceId, userId, readerId, connectionId };
  });
  const target = { workspaceId: ids.workspaceId, publicId: "linear" };
  const owner = t.withIdentity({ subject: ids.userId });
  const values = { ...target, operationId: crypto.randomUUID(), expectedRevision: 1,
    selectedTeamIds: ["team-a"], excludedIssueIds: ["skip"] };
  return { t, ...ids, target, owner, values };
}

test("filter updates fence stale pages, respect global exclusions, preserve preferences and hide IDs from audit", async () => {
  const h = await setup();
  const unrelated = { timezone: "Asia/Tokyo", workHours: [], bufferMinutes: 27,
    autonomyPolicy: { planApplication: "review" as const, lockManuallyMovedBlocks: false },
    notificationSettings: { enabled: true, native: true, webPush: false } };
  const filters = [{ provider: "linear" as const, excludedObjectIds: ["global-skip"] }, { provider: "github" as const }];
  const prefsId = await h.t.run(({ db }) => db.insert("preferences", { ...recordVersion, workspaceId: h.workspaceId,
    userId: h.userId, publicId: "prefs", ...unrelated, importFilters: filters }));
  expect(await h.owner.query(anyApi.connectionFilters.get, h.target)).toMatchObject({ selectedTeamIds: null,
    consentedTeamIds: ["team-a", "team-b"], excludedIssueIds: [], globalFiltersApplied: true });
  const saved = await h.owner.mutation(anyApi.connectionFilters.update, h.values);
  expect(saved.revision).toBe(2);
  expect(await h.owner.mutation(anyApi.connectionFilters.update, h.values)).toEqual(saved);
  await expect(h.owner.mutation(anyApi.connectionFilters.update, { ...h.values, selectedTeamIds: [] })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  const prefs = await h.t.run(({ db }) => db.get(prefsId));
  expect(prefs).toMatchObject({ ...unrelated, revision: 2 });
  expect(prefs!.importFilters.slice(0, 2)).toEqual(filters);
  const applyPage = (teamId: string, revision: number) => h.t.mutation(anyApi.linearSync.applyPage, { workspaceId: h.workspaceId,
    connectionId: h.connectionId, teamId, viewerId: "viewer", cursor: "p1", expectedConnectionRevision: revision,
    expectedCheckpointRevision: 0, changes: ["allowed", "skip", "global-skip"].map(issueId => ({ kind: "issue", issueId,
      teamId, sourceUpdatedAt: 10, assigneeId: "viewer", active: true, identifier: issueId, title: issueId, state: "Open" })) });
  await expect(applyPage("team-a", 1)).rejects.toThrow(/REVISION_CONFLICT/);
  await applyPage("team-b", 2);
  await applyPage("team-a", 2);
  expect((await h.t.run(({ db }) => db.query("tasks").collect())).map(task => task.title)).toEqual(["allowed"]);
  const audit = await h.t.run(({ db }) => db.query("activityEvents").collect());
  expect(JSON.stringify(audit)).not.toMatch(/team-a|global-skip|viewer|"skip"/);
  const fresh = await h.owner.query(anyApi.connectionFilters.get, h.target);
  expect(fresh).toMatchObject({ selectedTeamIds: ["team-a"], excludedIssueIds: ["skip"], revision: 2 });
  expect(JSON.stringify(fresh)).not.toMatch(/global-skip|viewer|secretRef/);
});

test("older filter clients preserve the inactive issue choice and can replay their original updates", async () => {
  const h = await setup();
  const settings = () => h.owner.query(anyApi.connectionFilters.get, h.target);
  expect((await settings()).inactiveIssueAction).toBe("keep");
  const original = await h.owner.mutation(anyApi.connectionFilters.update, h.values);
  const optIn = { ...h.values, expectedRevision: 2, operationId: crypto.randomUUID(), inactiveIssueAction: "waiting" };
  const saved = await h.owner.mutation(anyApi.connectionFilters.update, optIn);
  expect((await settings()).inactiveIssueAction).toBe("waiting");
  expect(await h.owner.mutation(anyApi.connectionFilters.update, h.values)).toEqual(original);
  await expect(h.owner.mutation(anyApi.connectionFilters.update, { ...optIn, inactiveIssueAction: "keep" }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await h.owner.mutation(anyApi.connectionFilters.update, { ...h.values, expectedRevision: 3,
    operationId: crypto.randomUUID(), excludedIssueIds: [] });
  expect(await settings()).toMatchObject({ revision: 4, excludedIssueIds: [], inactiveIssueAction: "waiting" });
  await h.owner.mutation(anyApi.connectionFilters.update, { ...optIn, inactiveIssueAction: "keep",
    expectedRevision: 4, operationId: crypto.randomUUID() });
  expect((await settings()).inactiveIssueAction).toBe("keep");
  expect(await h.owner.mutation(anyApi.connectionFilters.update, optIn)).toEqual(saved);
  expect((await settings()).inactiveIssueAction).toBe("keep");
});

test("paused owners can reset filters, including an empty team selection, without changing consent", async () => {
  const h = await setup();
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "paused" }));
  await h.owner.mutation(anyApi.connectionFilters.update, { ...h.values, selectedTeamIds: [], excludedIssueIds: [] });
  expect(await h.owner.query(anyApi.connectionFilters.get, h.target)).toMatchObject({ revision: 2, selectedTeamIds: [] });
  const reset = { ...h.values, expectedRevision: 2, operationId: crypto.randomUUID(), selectedTeamIds: null, excludedIssueIds: [] };
  await h.owner.mutation(anyApi.connectionFilters.update, reset);
  expect(await h.owner.query(anyApi.connectionFilters.get, h.target)).toMatchObject({ revision: 3, selectedTeamIds: null });
  const connection = await h.t.run(({ db }) => db.get(h.connectionId));
  expect(connection).toMatchObject({ state: "paused", scopeIds: ["team-a", "team-b"], grantedScopes: ["read"] });
  const prefs = await h.t.run(({ db }) => db.query("preferences").unique());
  expect(prefs).toMatchObject({ revision: 2, importFilters: [], timezone: "UTC",
    notificationSettings: { enabled: false, native: false, webPush: false } });
});

test("invalid scope, status, input, version, provider or owner cannot read or change the filter", async () => {
  const h = await setup();
  for (const override of [{ selectedTeamIds: ["other"] }, { selectedTeamIds: ["team-a", "team-a"] },
    { excludedIssueIds: ["*"] }, { excludedIssueIds: ["same", "same"] },
    { excludedIssueIds: Array.from({ length: 129 }, (_, i) => "id-" + i) }]) {
    await expect(h.owner.mutation(anyApi.connectionFilters.update, { ...h.values, ...override })).rejects.toThrow(/INVALID_CONNECTION_FILTER/);
  }
  await expect(h.owner.mutation(anyApi.connectionFilters.update, { ...h.values, expectedRevision: 5 })).rejects.toThrow(/REVISION_CONFLICT/);
  const reader = h.t.withIdentity({ subject: h.readerId });
  await expect(reader.query(anyApi.connectionFilters.get, h.target)).rejects.toThrow(/FORBIDDEN/);
  await expect(reader.mutation(anyApi.connectionFilters.update, h.values)).rejects.toThrow(/FORBIDDEN/);
  for (const override of [{ state: "disconnected" as const }, { state: "reauthorization_required" as const },
    { state: "active" as const, provider: "outlook" as const },
    { provider: "linear" as const, userId: h.readerId }]) {
    await h.t.run(({ db }) => db.patch(h.connectionId, override));
    await expect(h.owner.query(anyApi.connectionFilters.get, h.target)).rejects.toThrow(/CONNECTION_UNAVAILABLE/);
    await expect(h.owner.mutation(anyApi.connectionFilters.update, h.values)).rejects.toThrow(/CONNECTION_UNAVAILABLE/);
  }
  expect(await h.t.run(({ db }) => db.query("preferences").collect())).toEqual([]);
  expect(await h.t.run(({ db }) => db.query("activityEvents").collect())).toEqual([]);
});

test("the filter editor gets names for consented teams only, and none when no name is stored", async () => {
  const h = await setup();
  expect(await h.owner.query(anyApi.connectionFilters.get, h.target)).not.toHaveProperty("teamNames");
  await h.t.run(({ db }) => db.patch(h.connectionId, { linearTeamNames: { "team-a": "Design", "team-gone": "Left behind" } }));
  const fresh = await h.owner.query(anyApi.connectionFilters.get, h.target);
  expect(fresh.consentedTeamIds).toEqual(["team-a", "team-b"]);
  expect(fresh.teamNames).toEqual({ "team-a": "Design" });
});
