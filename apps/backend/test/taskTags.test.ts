import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { createAgentTask, updateAgentTask } from "../convex/model/agentTasks";
import { tagListLimit } from "../convex/model/taskTags";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

afterEach(() => { vi.useRealTimers(); });

type Tag = { publicId: string; name: string; color: string; revision: number };

async function fixture() {
  vi.useFakeTimers();
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/tags.ts": () => import("../convex/tags"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [ownerId, strangerId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const stranger = t.withIdentity({ subject: strangerId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const tags = async () => (await owner.query(anyApi.tags.list, { workspaceId })) as Tag[];
  const tag = async (name: string) => (await tags()).find(row => row.name === name)!;
  const apply = (command: Record<string, unknown>) => owner.mutation(anyApi.tags.apply, { workspaceId, command });
  const task = (publicId: string) => t.run(async ({ db }) => (await db.query("tasks").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique())!);
  const write = (command: Record<string, unknown>) =>
    owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command });
  const settle = () => t.finishAllScheduledFunctions(() => vi.runAllTimers());
  return { t, owner, stranger, workspaceId, tags, tag, apply, task, write, settle };
}

test("a task's tags join the list in one spelling, and the board shows them", async () => {
  const { owner, workspaceId, tags, task, write } = await fixture();
  await write({ kind: "task.create", publicId: crypto.randomUUID(), title: "Unrelated" });
  const publicId = crypto.randomUUID();
  await write({ kind: "task.create", publicId, title: "Fix the build", plannedDate: "2027-04-01", tags: [" code ", "HW", "Code"] });
  expect((await task(publicId)).tags).toEqual(["code", "HW"]);
  expect((await tags()).map(({ name, color }) => ({ name, color }))).toEqual([
    { name: "code", color: "red" }, { name: "HW", color: "orange" }]);

  await write({ kind: "task.update", publicId, expectedRevision: 1, patch: { tags: ["hw", "school  work"] } });
  expect((await task(publicId)).tags).toEqual(["HW", "school work"]);
  expect((await tags()).map(row => row.name)).toEqual(["code", "HW", "school work"]);

  const board = await owner.query(anyApi.agenda.board, { workspaceId, from: "2027-04-01", days: 1 });
  expect(board.columns[0].tasks).toEqual([expect.objectContaining({ publicId, tags: ["HW", "school work"] })]);

  await write({ kind: "task.update", publicId, expectedRevision: 2, patch: { tags: null } });
  expect((await task(publicId)).tags).toBeUndefined();
  await expect(write({ kind: "task.create", publicId: crypto.randomUUID(), title: "Blank", tags: ["  "] }))
    .rejects.toThrow("INVALID_ARGUMENT");
});

test("the owner adds, recolors, renames and deletes tags, and tasks follow", async () => {
  const { t, stranger, workspaceId, tags, tag, apply, task, write, settle } = await fixture();
  const created = await apply({ kind: "create", name: "  hw ", color: "slate" });
  expect(created).toMatchObject({ name: "hw", color: "slate", revision: 1 });
  await expect(apply({ kind: "create", name: "HW" })).rejects.toThrow("ALREADY_EXISTS");
  await expect(stranger.mutation(anyApi.tags.apply, { workspaceId, command: { kind: "create", name: "x" } })).rejects.toThrow();
  await expect(stranger.query(anyApi.tags.list, { workspaceId })).rejects.toThrow();

  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await write({ kind: "task.create", publicId: ids[0], title: "One", tags: ["hw", "code"] });
  await write({ kind: "task.create", publicId: ids[1], title: "Two", tags: ["code"] });
  await write({ kind: "task.create", publicId: ids[2], title: "Three", tags: ["HW"] });
  // Many tasks without the tag, so the walk spans pages.
  await t.run(async ({ db }) => {
    for (let index = 0; index < 150; index++) await db.insert("tasks", taskRecord(workspaceId, `filler-${index}`, { tags: ["other"] }));
  });

  const recolored = await apply({ kind: "update", publicId: created.publicId, expectedRevision: 1, color: "blue" });
  expect(recolored).toMatchObject({ color: "blue", revision: 2 });
  await expect(apply({ kind: "update", publicId: created.publicId, expectedRevision: 1, color: "red" })).rejects.toThrow("REVISION_CONFLICT");
  await expect(apply({ kind: "update", publicId: created.publicId, expectedRevision: 2, name: "Code" })).rejects.toThrow("ALREADY_EXISTS");

  await apply({ kind: "update", publicId: created.publicId, expectedRevision: 2, name: "homework" });
  await settle();
  expect((await task(ids[0])).tags).toEqual(["homework", "code"]);
  expect((await task(ids[2])).tags).toEqual(["homework"]);
  expect((await task(ids[2])).revision).toBe(2);
  expect((await task("filler-3")).revision).toBe(1);

  const code = await tag("code");
  await apply({ kind: "delete", publicId: code.publicId, expectedRevision: code.revision });
  await settle();
  expect((await task(ids[0])).tags).toEqual(["homework"]);
  expect((await task(ids[1])).tags).toBeUndefined();
  expect((await tags()).map(row => row.name)).toEqual(["homework"]);
});

test("a rename made while an earlier one is still reaching tasks wins", async () => {
  const { t, workspaceId, tag, apply, task, settle } = await fixture();
  const created = await apply({ kind: "create", name: "a" });
  await t.run(async ({ db }) => {
    for (let index = 0; index < 250; index++) await db.insert("tasks", taskRecord(workspaceId, `t-${String(index).padStart(3, "0")}`, { tags: ["a"] }));
  });
  await apply({ kind: "update", publicId: created.publicId, expectedRevision: 1, name: "b" });
  // The first walk has done one page when the tag is renamed again.
  await t.finishInProgressScheduledFunctions();
  await apply({ kind: "update", publicId: created.publicId, expectedRevision: 2, name: "c" });
  await settle();
  const all = await t.run(({ db }) => db.query("tasks").collect());
  expect(new Set(all.flatMap(row => row.tags ?? []))).toEqual(new Set(["c"]));
  expect((await task("t-249")).tags).toEqual(["c"]);
  expect((await tag("c")).revision).toBe(3);
});

test("the Backlog's tasks with one tag come back in backlog order", async () => {
  const { t, owner, workspaceId } = await fixture();
  await t.run(async ({ db }) => {
    for (let index = 0; index < 60; index++) {
      await db.insert("tasks", taskRecord(workspaceId, `inbox-${index}`, { status: "inbox", rank: 60 - index, tags: index % 20 ? ["other"] : ["HW"] }));
    }
    await db.insert("tasks", taskRecord(workspaceId, "waiting", { status: "waiting", tags: ["hw"] }));
    await db.insert("tasks", taskRecord(workspaceId, "ready", { status: "ready", tags: ["hw"] }));
    await db.insert("tasks", taskRecord(workspaceId, "pull", { status: "inbox", tags: ["hw"], tracksPullRequest: true }));
  });
  const result = await owner.query(anyApi.tags.tagged, { workspaceId, tag: "hw" });
  expect(result.inbox.map((task: { publicId: string }) => task.publicId)).toEqual(["inbox-40", "inbox-20", "inbox-0"]);
  expect(result.waiting).toEqual([expect.objectContaining({ publicId: "waiting", tags: ["hw"] })]);
  expect(result.partial).toBe(false);
});

test("the list holds at most a hundred tags", async () => {
  const { t, workspaceId, apply, write } = await fixture();
  await t.run(async ({ db }) => {
    for (let rank = 0; rank < tagListLimit; rank++) {
      await db.insert("taskTags", { workspaceId, publicId: `tag-${rank}`, name: `t${rank}`, key: `t${rank}`, color: "slate", rank, ...recordVersion });
    }
  });
  await expect(apply({ kind: "create", name: "one more" })).rejects.toThrow("TAG_LIMIT");
  await expect(write({ kind: "task.create", publicId: crypto.randomUUID(), title: "x", tags: ["one more"] })).rejects.toThrow("TAG_LIMIT");
  await write({ kind: "task.create", publicId: crypto.randomUUID(), title: "x", tags: ["T7"] });
});

test("Dot reads the tag list and tags tasks with it", async () => {
  const { t, workspaceId, tags, task } = await fixture();
  const grant = await t.run(async ({ db }) => {
    const workspace = (await db.get("workspaces", workspaceId))!;
    const credentialId = await db.insert("agentCredentials", { workspaceId, userId: workspace.ownerId, publicId: "credential",
      label: "Dot", tokenHash: "fixture", scopes: [], expiresAt: Date.now() + 60_000, ...recordVersion });
    return { workspace, actor: { kind: "agent" as const, credentialId } };
  });
  const reason = "Sorting the backlog";
  await t.run(({ db }) => createAgentTask(db, grant, { publicId: "dot-task", operationId: crypto.randomUUID(), reason,
    task: { title: "Problem set 4", tags: ["hw"] } }));
  await t.run(({ db }) => updateAgentTask(db, grant, { publicId: "dot-task", operationId: crypto.randomUUID(), reason,
    expectedRevision: 1, patch: { tags: ["HW", "math"] } }));
  expect((await task("dot-task")).tags).toEqual(["hw", "math"]);
  expect((await tags()).map(row => row.name)).toEqual(["hw", "math"]);
});

test("legacy planning tokens leave room for ordinary tags and cannot be retagged from Settings", async () => {
  const { t, workspaceId, tags, apply, task, write } = await fixture();
  await t.run(async ({ db }) => {
    for (let rank = 0; rank < tagListLimit; rank++) {
      const name = "depends-on:task-" + rank;
      await db.insert("taskTags", { ...recordVersion, workspaceId, name, key: name, rank, publicId: "tag-" + rank, color: "red" });
    }
  });
  expect(await tags()).toEqual([]);
  await expect(apply({ kind: "delete", publicId: "tag-0", expectedRevision: 1 })).rejects.toThrow("NOT_FOUND");
  await expect(apply({ kind: "create", name: "End:Due" })).rejects.toThrow("INVALID_ARGUMENT");
  const visible = ["Milestones", "Start:here", "end:review", "Code"];
  const tokens = ["workstream:Firmware", "start:2027-03-02", "end:due", "milestone", "depends-on:task-0"];
  await write({ kind: "task.create", publicId: "gate", title: "Review", tags: [...tokens, ...visible] });
  expect((await tags()).map(row => row.name)).toEqual(visible);
  const first = (await tags())[0];
  await expect(apply({ kind: "update", publicId: first.publicId, expectedRevision: 1, name: "Milestone" })).rejects.toThrow("INVALID_ARGUMENT");
  expect((await task("gate")).tags).toEqual([...tokens, ...visible]);
  const timeline = { start: "2027-03-04", end: "due", milestone: true, dependsOn: ["task-0"] };
  await write({ kind: "task.update", publicId: "gate", expectedRevision: 1, patch: { timeline } });
  expect(await task("gate")).toMatchObject({ timeline, tags: ["workstream:Firmware", ...visible] });
  await write({ kind: "task.update", publicId: "gate", expectedRevision: 2, patch: { timeline: null } });
  expect((await task("gate")).timeline).toBeUndefined();
  expect((await task("gate")).tags).toEqual(["workstream:Firmware", ...visible]);
});
