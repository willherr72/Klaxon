import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { applyTaskDomainCommand } from "../convex/model/taskDomain";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

// Isolate membership policy from provider verification. The live provider test
// exercises the session-to-user lookup and revocation with signed tokens.
vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

function endpointBackend() {
  return convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/projects.ts": () => import("../convex/projects"),
    "../convex/steps.ts": () => import("../convex/steps"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
}

test("registered queries return the caller's rows and reject a foreign workspace or an absent session", async () => {
  const t = endpointBackend();
  const [aliceId, bobId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const alice = t.withIdentity({ subject: aliceId });
  const bob = t.withIdentity({ subject: bobId });
  const personal = await alice.mutation(anyApi.workspaces.ensurePersonal, {});
  await bob.mutation(anyApi.workspaces.ensurePersonal, {});
  await t.run(({ db }) => db.insert("tasks", taskRecord(personal._id, "task-1")));
  const paginationOpts = { cursor: null, numItems: 5 };
  const args = { workspaceId: personal._id, filter: { kind: "status", status: "ready" }, paginationOpts };
  expect((await alice.query(anyApi.tasks.list, args)).page.map((row: { publicId: string }) => row.publicId)).toEqual(["task-1"]);
  expect((await alice.query(anyApi.workspaces.list, { paginationOpts })).page).toHaveLength(1);
  await expect(bob.query(anyApi.tasks.list, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(bob.query(anyApi.tasks.get, { workspaceId: personal._id, publicId: "task-1" })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(t.query(anyApi.tasks.list, args)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(t.mutation(anyApi.workspaces.ensurePersonal, {})).rejects.toThrow(/UNAUTHENTICATED/);
});

test("ranked status pages respect rank edits, imported ties, creation order and workspace access", async () => {
  const t = endpointBackend();
  const [ownerId, otherId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const { _id: workspaceId } = await owner.mutation(api.workspaces.ensurePersonal, {});
  const foreign = await other.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "last", { rank: 9 }));
    await db.insert("tasks", taskRecord(workspaceId, "z-manual", { rank: 0 }));
    await db.insert("tasks", taskRecord(workspaceId, "imported-later", { rank: 0, rankTieBreak: 4 }));
    await db.insert("tasks", taskRecord(workspaceId, "a-manual", { rank: 0 }));
    await db.insert("tasks", taskRecord(workspaceId, "imported-earlier", { rank: 0, rankTieBreak: 2 }));
    await db.insert("tasks", taskRecord(workspaceId, "first", { rank: -1.5 }));
    await db.insert("tasks", taskRecord(workspaceId, "waiting", { status: "waiting", rank: -3 }));
    await db.insert("tasks", taskRecord(foreign._id, "foreign", { rank: -9 }));
  });
  const args = { workspaceId, filter: { kind: "rankedStatus", status: "ready" } as const };
  const read = (cursor: string | null) => owner.query(api.tasks.list, { ...args, paginationOpts: { numItems: 4, cursor } });
  const ids = (page: { page: { publicId: string }[] }) => page.page.map(row => row.publicId);
  const first = await read(null);
  expect(ids(first)).toEqual(["first", "z-manual", "a-manual", "imported-earlier"]);
  expect(first.isDone).toBe(false);
  const second = await read(first.continueCursor);
  expect(ids(second)).toEqual(["imported-later", "last"]);
  expect(second.isDone).toBe(true);
  const continuation = { ...args, paginationOpts: { numItems: 4, cursor: first.continueCursor } };
  await expect(other.query(api.tasks.list, continuation)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(t.query(api.tasks.list, continuation)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(owner.query(api.tasks.list, { ...args, paginationOpts: { numItems: 51, cursor: null } })).rejects.toThrow(/50/);

  await owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.update", publicId: "imported-later", expectedRevision: 1, patch: { rank: -2 } } });
  expect(ids(await read(null))).toEqual(["imported-later", "first", "z-manual", "a-manual"]);
  const originalOrder = await owner.query(api.tasks.list, {
    workspaceId, filter: { kind: "status", status: "ready" }, paginationOpts: { numItems: 10, cursor: null },
  });
  expect(ids(originalOrder)).toEqual(["last", "z-manual", "imported-later", "a-manual", "imported-earlier", "first"]);
});

test("an explicit workspace link opens only the selected workspace with current owner membership", async () => {
  const t = endpointBackend();
  const [ownerId, otherId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const personal = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const args = { publicId: "restored-copy" };
  const version = { createdAt: 1, updatedAt: 1, revision: 1 };
  const { workspaceId, membershipId } = await t.run(async ({ db }) => {
    const workspaceId = await db.insert("workspaces", { ownerId, name: personal.name, ...args, ...version });
    const membershipId = await db.insert("memberships", {
      workspaceId, userId: ownerId, role: "owner", publicId: "copy-owner", ...version,
    });
    await db.insert("memberships", { workspaceId, userId: otherId, role: "planner", publicId: "other", ...version });
    return { workspaceId, membershipId };
  });

  expect(await owner.query(anyApi.workspaces.getOwned, args)).toMatchObject({ _id: workspaceId, name: personal.name });
  await expect(owner.query(anyApi.workspaces.getOwned, { publicId: "missing" })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(other.query(anyApi.workspaces.getOwned, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(t.query(anyApi.workspaces.getOwned, args)).rejects.toThrow(/UNAUTHENTICATED/);
  await t.run(({ db }) => db.delete(membershipId));
  await expect(owner.query(anyApi.workspaces.getOwned, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await t.run(async ({ db }) => {
    expect((await db.get(ownerId))?.personalWorkspaceId).toBe(personal._id);
    expect((await db.get(otherId))?.personalWorkspaceId).toBeUndefined();
  });
});

async function startupFixture() {
  const t = endpointBackend();
  const [ownerId, otherId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const personal = await owner.mutation(api.workspaces.ensurePersonal, {});
  const copy = await t.run(async ({ db }) => {
    const workspaceId = await db.insert("workspaces", { ...recordVersion, ownerId, name: "Personal", publicId: "copy" });
    const membershipId = await db.insert("memberships", {
      ...recordVersion, workspaceId, userId: ownerId, role: "owner", publicId: "copy-owner",
    });
    return { workspaceId, membershipId };
  });
  return { t, owner, other, ownerId, otherId, personal, ...copy };
}

test("only an opt-in startup open follows the saved choice, leaving Personal and workspace data intact", async () => {
  const { t, owner, ownerId, personal, workspaceId } = await startupFixture();
  const open = () => owner.mutation(api.workspaces.ensurePersonal, { openStartup: true });
  const snapshot = () => t.run(async ({ db }) => ({
    workspaces: await db.query("workspaces").collect(), grants: await db.query("memberships").collect(),
    tasks: await db.query("tasks").collect(), events: await db.query("activityEvents").collect(),
    scheduled: await db.system.query("_scheduled_functions").collect(),
  }));
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "existing-task")));
  const before = await snapshot();
  expect(await open()).toEqual(personal);
  expect(await owner.query(api.workspaces.getStartupPreference, { workspaceId })).toEqual({
    revision: 0, isStartup: false, isPersonal: false,
  });
  const request = { workspaceId, expectedRevision: 0, operationId: crypto.randomUUID() };
  expect(await owner.mutation(api.workspaces.setStartupPreference, request)).toEqual({
    revision: 1, isStartup: true, isPersonal: false,
  });
  const copy = await owner.query(api.workspaces.getOwned, { publicId: "copy" });
  expect(await open()).toEqual({ ...copy, startupOverride: true });
  expect(await owner.mutation(api.workspaces.ensurePersonal, {})).toEqual(personal);
  expect(await owner.mutation(api.workspaces.ensurePersonal, { openStartup: false })).toEqual(personal);
  expect(await t.run(({ db }) => ensurePersonalWorkspace(db, ownerId))).toEqual(personal);
  expect(await owner.query(api.workspaces.getStartupPreference, { workspaceId: personal._id })).toEqual({
    revision: 1, isStartup: false, isPersonal: true,
  });
  expect(await snapshot()).toEqual(before);
});

test("startup choices compare account revisions and replay the original result after a later reset", async () => {
  const { owner, personal, workspaceId } = await startupFixture();
  const choose = { workspaceId, expectedRevision: 0, operationId: crypto.randomUUID() };
  const reset = { workspaceId: personal._id, expectedRevision: 1, operationId: crypto.randomUUID() };
  expect(await owner.query(api.workspaces.getStartupPreference, { workspaceId: personal._id })).toEqual({
    revision: 0, isStartup: true, isPersonal: true,
  });
  await expect(owner.mutation(api.workspaces.setStartupPreference, { ...choose, operationId: "invalid" }))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  const original = await owner.mutation(api.workspaces.setStartupPreference, choose);
  await expect(owner.mutation(api.workspaces.setStartupPreference, { ...reset, expectedRevision: 0 }))
    .rejects.toThrow(/REVISION_CONFLICT/);
  await expect(owner.mutation(api.workspaces.setStartupPreference, { ...reset, operationId: choose.operationId }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await expect(owner.mutation(api.workspaces.setStartupPreference, { ...choose, expectedRevision: 1 }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  expect(await owner.mutation(api.workspaces.setStartupPreference, reset)).toEqual({
    revision: 2, isStartup: true, isPersonal: true,
  });
  expect(await owner.mutation(api.workspaces.setStartupPreference, { ...choose, operationId: choose.operationId.toUpperCase() }))
    .toEqual(original);
  expect(await owner.mutation(api.workspaces.ensurePersonal, { openStartup: true })).toEqual(personal);
  expect(await owner.query(api.workspaces.getStartupPreference, { workspaceId })).toEqual({
    revision: 2, isStartup: false, isPersonal: false,
  });
});

test("a withdrawn startup grant blocks opening and replay, while the owner can explicitly reset from Personal", async () => {
  const { t, owner, other, otherId, personal, workspaceId, membershipId } = await startupFixture();
  const request = { workspaceId, expectedRevision: 0, operationId: crypto.randomUUID() };
  const foreign = await other.mutation(api.workspaces.ensurePersonal, {});
  await t.run(({ db }) => db.insert("memberships", {
    ...recordVersion, workspaceId, userId: otherId, role: "planner", publicId: "other-member",
  }));
  await expect(t.query(api.workspaces.getStartupPreference, { workspaceId })).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(t.mutation(api.workspaces.setStartupPreference, request)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(other.query(api.workspaces.getStartupPreference, { workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE|FORBIDDEN/);
  await expect(other.mutation(api.workspaces.setStartupPreference, request)).rejects.toThrow(/WORKSPACE_UNAVAILABLE|FORBIDDEN/);
  await owner.mutation(api.workspaces.setStartupPreference, request);
  expect(await other.query(api.workspaces.getStartupPreference, { workspaceId: foreign._id })).toEqual({
    revision: 0, isStartup: true, isPersonal: true,
  });
  // Different accounts can independently submit the same UUID.
  await other.mutation(api.workspaces.setStartupPreference, { ...request, workspaceId: foreign._id });
  await t.run(({ db }) => db.delete(membershipId));
  await expect(owner.mutation(api.workspaces.ensurePersonal, { openStartup: true })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.mutation(api.workspaces.setStartupPreference, request)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.query(api.workspaces.getStartupPreference, { workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  expect(await owner.mutation(api.workspaces.ensurePersonal, {})).toEqual(personal);
  const state = await owner.query(api.workspaces.getStartupPreference, { workspaceId: personal._id });
  expect(state).toEqual({ revision: 1, isStartup: false, isPersonal: true });
  await owner.mutation(api.workspaces.setStartupPreference, {
    workspaceId: personal._id, expectedRevision: state.revision, operationId: crypto.randomUUID(),
  });
  expect(await owner.mutation(api.workspaces.ensurePersonal, { openStartup: true })).toEqual(personal);
});

test("competing startup selections across workspaces can consume an account revision only once", async () => {
  const { owner, personal, workspaceId } = await startupFixture();
  const choices = [workspaceId, personal._id];
  const results = await Promise.allSettled(choices.map(id => owner.mutation(api.workspaces.setStartupPreference, {
    workspaceId: id, expectedRevision: 0, operationId: crypto.randomUUID(),
  })));
  const winners = results.flatMap((result, index) => result.status === "fulfilled" ? [choices[index]] : []);
  expect(winners).toHaveLength(1);
  const conflict = results.find(result => result.status === "rejected");
  expect(String(conflict?.reason)).toMatch(/REVISION_CONFLICT/);
  expect(await owner.mutation(api.workspaces.ensurePersonal, { openStartup: true })).toMatchObject({ _id: winners[0] });
  expect(await owner.query(api.workspaces.getStartupPreference, { workspaceId: winners[0] })).toMatchObject({
    revision: 1, isStartup: true,
  });
});

test("projects and ordered steps can be read back from their workspace", async () => {
  const t = endpointBackend();
  const userId = await t.run(({ db }) => db.insert("users", {}));
  const user = t.withIdentity({ subject: userId });
  const { _id: workspaceId } = await user.mutation(anyApi.workspaces.ensurePersonal, {});
  const apply = (command: Record<string, string | number>) =>
    user.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command });
  await apply({ kind: "project.create", publicId: "course", name: "Course" });
  const paginationOpts = { cursor: null, numItems: 8 };
  const projects = await user.query(anyApi.projects.list, { workspaceId, paginationOpts });
  expect(projects.page.map((p: { name: string }) => p.name)).toEqual(["Course"]);
  await apply({ kind: "task.create", publicId: "learn", title: "Practice", projectId: projects.page[0]._id });
  const task = await user.query(anyApi.tasks.get, { workspaceId, publicId: "learn" });
  await apply({ kind: "step.create", publicId: "later", taskId: task._id, title: "Review", rank: 2 });
  await apply({ kind: "step.create", publicId: "first", taskId: task._id, title: "Prepare", rank: 1 });
  const steps = await user.query(anyApi.steps.list, { workspaceId, taskId: task._id, paginationOpts });
  expect(steps.page.map((s: { title: string }) => s.title)).toEqual(["Prepare", "Review"]);
});

test("project area pages preserve rank and historical labels across sparse workspace histories", async () => {
  const t = endpointBackend();
  const [ownerId, otherId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const { _id: workspaceId } = await owner.mutation(api.workspaces.ensurePersonal, {});
  const elsewhere = await other.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    const rows = [
      { publicId: "club", rank: 7, area: "club" },
      { publicId: "last", rank: 6, area: "work" },
      { publicId: "archived", rank: 5, area: "  WoRk\t", archivedAt: 10 },
      { publicId: "custom", rank: 4, area: "team work" },
      { publicId: "home", rank: 3, area: "  PErSonAl  " },
      { publicId: "missing", rank: 2 },
      { publicId: "blank", rank: 1, area: "  " },
    ];
    for (const row of rows) {
      await db.insert("projects", { workspaceId, name: row.publicId, ...row, ...recordVersion });
    }
    await db.insert("projects", { workspaceId: elsewhere._id, publicId: "foreign", name: "Foreign", rank: 5, area: "work", ...recordVersion });
  });
  const list = (area?: "work" | "personal", cursor: string | null = null, numItems = 2) =>
    owner.query(api.projects.list, { workspaceId, area, paginationOpts: { cursor, numItems } });
  const first = await list("work");
  expect(first).toMatchObject({ page: [], isDone: false });
  expect(await t.mutation(internal.projects.backfillAreaIndex, { workspaceId })).toEqual({ updated: 7, hasMore: false });
  expect(await t.mutation(internal.projects.backfillAreaIndex, { workspaceId })).toEqual({ updated: 0, hasMore: false });
  expect((await list("work")).page.map(row => row.publicId)).toEqual(["archived", "last"]);
  const replay = await owner.query(api.projects.list, { workspaceId, area: "work",
    paginationOpts: { cursor: null, endCursor: first.continueCursor, numItems: 2 } });
  expect(replay.page).toEqual([]);
  await expect(list("personal", first.continueCursor)).rejects.toThrow(/InvalidCursor/);
  const second = await list("work", first.continueCursor);
  expect(second).toMatchObject({ page: [], isDone: false });
  const third = await list("work", second.continueCursor);
  expect(third.page.map(row => row.publicId)).toEqual(["archived", "last"]);
  expect(third.page[0]).toMatchObject({ area: "  WoRk\t", archivedAt: 10 });
  expect(third.isDone).toBe(false);
  const range = (cursor: string | null, endCursor: string) => owner.query(api.projects.list, {
    workspaceId, area: "work", paginationOpts: { cursor, endCursor, numItems: 1 },
  });
  const expanded = await range(null, third.continueCursor);
  expect(expanded.pageStatus).toBe("SplitRecommended");
  const left = await range(null, expanded.splitCursor!);
  const right = await range(expanded.splitCursor!, third.continueCursor);
  expect([...left.page, ...right.page]).toEqual(third.page);
  expect(await list("work", third.continueCursor)).toMatchObject({ page: [], isDone: true });
  expect((await list("personal", null, 10)).page.map(row => row.publicId)).toEqual(["home"]);
  expect((await list(undefined, null, 10)).page.map(row => row.publicId)).toEqual([
    "blank", "missing", "home", "custom", "archived", "last", "club",
  ]);
  const args = { workspaceId, area: "work" as const, paginationOpts: { cursor: first.continueCursor, numItems: 2 } };
  await expect(other.query(api.projects.list, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(t.query(api.projects.list, args)).rejects.toThrow(/UNAUTHENTICATED/);
});

test("a sparse area opens directly and an edited project changes area without altering its label", async () => {
  const t = endpointBackend();
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await owner.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    for (let rank = 0; rank < 120; rank++) {
      await applyTaskDomainCommand(db, workspaceId, {
        kind: "project.create", publicId: "w-" + rank, name: "Work", area: "work", rank,
      });
    }
  });
  const apply = (command: Parameters<typeof applyTaskDomainCommand>[2]) =>
    owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command });
  const list = (area?: "work" | "personal") =>
    owner.query(api.projects.list, { workspaceId, area, paginationOpts: { cursor: null, numItems: 1 } });
  await apply({ kind: "project.create", publicId: "home", name: "Home", area: "  PERSONAL ", rank: 120 });
  const first = await list("personal");
  expect(first.page).toMatchObject([{ publicId: "home", area: "  PERSONAL " }]);
  expect(first.page[0]).not.toHaveProperty("areaBucket");
  expect((await list()).page[0]).not.toHaveProperty("areaBucket");
  const update = { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "project.update" as const, publicId: "w-0", expectedRevision: 1, patch: { area: "Personal" } } };
  const updated = await owner.mutation(api.tasks.apply, update);
  const moved = await list("personal");
  expect(moved.page.map(row => row.publicId)).toEqual(["w-0"]);
  expect((await owner.query(api.projects.list, { workspaceId, area: "personal",
    paginationOpts: { cursor: moved.continueCursor, numItems: 1 } })).page.map(row => row.publicId)).toEqual(["home"]);
  await apply({ kind: "project.update", publicId: "w-0", expectedRevision: 2, patch: { area: null } });
  expect(await owner.mutation(api.tasks.apply, update)).toEqual(updated);
  expect((await list("personal")).page.map(row => row.publicId)).toEqual(["home"]);
  expect((await list("work")).page.map(row => row.publicId)).toEqual(["w-1"]);
  expect((await list()).page[0]).not.toHaveProperty("area");
});

test("area backfill bounds each batch and leaves revisions and timestamps intact", async () => {
  const t = endpointBackend();
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await owner.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    for (let rank = 0; rank < 52; rank++) {
      await db.insert("projects", { workspaceId, publicId: "p-" + rank, name: "P", area: "Custom", rank, ...recordVersion });
    }
  });
  const backfill = () => t.mutation(internal.projects.backfillAreaIndex, { workspaceId });
  expect(await backfill()).toEqual({ updated: 50, hasMore: true });
  expect(await backfill()).toEqual({ updated: 2, hasMore: false });
  const project = await t.run(({ db }) => db.query("projects").first());
  expect(project).toMatchObject({ area: "Custom", areaBucket: "other", ...recordVersion });
});

test("registered writes require current access even when replaying a successful operation", async () => {
  const t = endpointBackend();
  const { owner, planner } = await t.run(async ({ db }) => ({
    owner: await db.insert("users", {}), planner: await db.insert("users", {}),
  }));
  const user = t.withIdentity({ subject: planner });
  const workspace = await t.withIdentity({ subject: owner }).mutation(anyApi.workspaces.ensurePersonal, {});
  const args = { workspaceId: workspace._id, operationId: crypto.randomUUID(),
    command: { kind: "task.create", publicId: "new-task", title: "Plan tomorrow" } };
  await expect(user.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const grant = await t.run(({ db }) => db.insert("memberships", {
    workspaceId: workspace._id, userId: planner, publicId: "planner", role: "planner",
    createdAt: 1, updatedAt: 1, revision: 1,
  }));
  const created = await user.mutation(anyApi.tasks.apply, args);
  expect(await user.mutation(anyApi.tasks.apply, args)).toEqual(created);
  await expect(user.mutation(anyApi.tasks.apply, { ...args, command: { ...args.command, title: "Changed" } }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await t.run(({ db }) => db.patch(grant, { role: "reader" }));
  await expect(user.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/FORBIDDEN/);
  expect((await user.query(anyApi.tasks.get, { workspaceId: workspace._id, publicId: "new-task" })).title).toBe("Plan tomorrow");
  await t.run(async ({ db }) => {
    expect(await db.query("operationReceipts").collect()).toHaveLength(1);
    expect(await db.query("activityEvents").collect()).toHaveLength(1);
    expect(await db.query("tasks").collect()).toHaveLength(1);
  });
});
