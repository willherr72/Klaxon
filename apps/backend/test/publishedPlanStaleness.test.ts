import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { addLocalDays, localWeekday } from "../convex/model/calendarTime";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/agentHistory.ts": () => import("../convex/agentHistory"),
    "../convex/agentPlanningContext.ts": () => import("../convex/agentPlanningContext"),
    "../convex/planning.ts": () => import("../convex/planning"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
  } });
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = addLocalDays(today, 1);
  const date = localWeekday(tomorrow) < 5 ? tomorrow : addLocalDays(tomorrow, 7 - localWeekday(tomorrow));
  const secondDate = addLocalDays(date, 1);
  const unrelatedDate = addLocalDays(secondDate, 1);
  const tokenHash = "a".repeat(64);
  const workspacePublicId = "published";
  const { userId, workspaceId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, workspacePublicId);
    const { ownerId: userId } = (await db.get("workspaces", workspaceId))!;
    await db.insert("memberships", { workspaceId, userId, publicId: "owner", role: "owner", ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId, publicId: "agent", label: "Planner",
      scopes: ["planning:read"], tokenHash, expiresAt: Date.now() + 600_000, ...recordVersion });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "changed", { plannedDate: date, estimateMinutes: 30 }));
    await db.insert("tasks", taskRecord(workspaceId, "unestimated"));
    await db.insert("tasks", taskRecord(workspaceId, "unrelated", { estimateMinutes: 20 }));
    for (const localDate of [date, secondDate, unrelatedDate]) {
      await db.insert("dayPlans", { workspaceId, publicId: localDate, localDate, timezone: "UTC", source: "agent",
        publishedAt: Date.now(), focusTaskIds: [], ...recordVersion });
    }
    await db.insert("timeBlocks", { workspaceId, publicId: "lock", taskId, localDate: secondDate, timezone: "UTC",
      startAt: Date.parse(secondDate + "T09:00:00Z"), endAt: Date.parse(secondDate + "T10:00:00Z"),
      locked: true, origin: "manual", ...recordVersion });
    return { userId, workspaceId };
  });
  const owner = t.withIdentity({ subject: userId });
  const update = (patch: object, expectedRevision = 1) => owner.mutation(anyApi.tasks.apply, {
    workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.update", publicId: "changed", expectedRevision, patch },
  });
  const create = (publicId: string, task: object) => owner.mutation(anyApi.tasks.apply, {
    workspaceId, operationId: crypto.randomUUID(), command: { kind: "task.create", publicId, title: publicId, ...task },
  });
  const read = (localDate: string) => owner.query(anyApi.agenda.today, {
    workspaceId, localDate, timezone: "UTC", asOf: Date.parse(localDate + "T12:00:00Z"),
  });
  const context = (localDate: string) => t.query(anyApi.agentPlanningContext.get, {
    workspacePublicId, tokenHash, date: localDate, timezone: "UTC",
  });
  const day = (localDate: string) => t.query(anyApi.agentHistory.day, {
    workspacePublicId, tokenHash, date: localDate, timezone: "UTC",
  });
  async function apply(localDate: string, taskPublicIds: string[], expectedDayPlanRevision: number) {
    const preview = await owner.mutation(anyApi.planning.preview, {
      workspaceId, localDate, taskPublicIds, expectedDayPlanRevision, operationId: crypto.randomUUID(),
    });
    return owner.mutation(anyApi.planning.apply, { workspaceId, publicId: preview.publicId,
      expectedRevision: preview.revision, operationId: crypto.randomUUID() });
  }
  return { t, owner, workspaceId, update, create, read, context, day, apply, date, secondDate, unrelatedDate };
}

test("a real task edit marks both the planned date and the published date of locked work for review", async () => {
  const f = await fixture();
  await f.update({ estimateMinutes: 45 });
  for (const date of [f.date, f.secondDate]) {
    expect((await f.read(date)).needsReplan).toBe(true);
    expect((await f.context(date)).dayPlan).toMatchObject({ needsReplan: true, revision: 2 });
  }
  expect((await f.read(f.unrelatedDate)).needsReplan).toBe(false);
});

test("no-op and unrelated previews preserve unresolved plan staleness", async () => {
  const f = await fixture();
  await f.update({ estimateMinutes: 45 });
  await f.apply(f.date, ["unestimated"], (await f.context(f.date)).dayPlan.revision);
  expect((await f.read(f.date)).needsReplan).toBe(true);
  await f.apply(f.date, ["unrelated"], (await f.context(f.date)).dayPlan.revision);
  expect((await f.context(f.date)).dayPlan.needsReplan).toBe(true);
  await f.apply(f.date, ["changed"], (await f.context(f.date)).dayPlan.revision);
  const current = await f.read(f.date);
  expect(current.needsReplan).toBe(false);
  expect(current).not.toHaveProperty("reviewTasks");
});

test("completing an undated focus task flags its published day and preserves earlier focus history", async () => {
  const f = await fixture();
  const past = addLocalDays(new Date().toISOString().slice(0, 10), -2);
  await f.t.run(async ({ db }) => {
    const task = (await db.query("tasks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", f.workspaceId).eq("publicId", "changed")).unique())!;
    await db.patch("tasks", task._id, { plannedDate: undefined });
    const block = (await db.query("timeBlocks").first())!;
    await db.delete("timeBlocks", block._id);
    const plan = (await db.query("dayPlans").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", f.workspaceId).eq("localDate", f.secondDate)).unique())!;
    await db.patch("dayPlans", plan._id, { focusTaskIds: [task._id] });
    await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: past, localDate: past, timezone: "UTC",
      source: "manual", publishedAt: Date.parse(past + "T12:00Z"), focusTaskIds: [task._id], ...recordVersion });
  });
  await f.update({ title: "Reviewed memo" });
  expect((await f.day(f.secondDate)).dayPlan).toMatchObject({ revision: 1, needsReplan: false });
  await f.update({ status: "done" }, 2);
  const reviewTasks = { items: [{ publicId: "changed", title: "Reviewed memo" }], partial: false };
  expect(await f.read(f.secondDate)).toMatchObject({ needsReplan: true, reviewTasks });
  expect((await f.context(f.secondDate)).dayPlan).toMatchObject({ revision: 2, needsReplan: true, reviewTasks });
  for (const date of [past, f.date, f.unrelatedDate]) {
    expect((await f.day(date)).dayPlan).toMatchObject({ revision: 1, needsReplan: false });
  }
});

test("focus index maintenance leaves the owner's saved plan response unchanged", async () => {
  const f = await fixture();
  const readPlan = () => f.owner.query(anyApi.planning.getDayPlan, { workspaceId: f.workspaceId, localDate: f.date });
  const before = await readPlan();
  await f.t.run(({ db }) => db.patch("dayPlans", before._id, { focusIndexCount: 0 }));
  expect(await readPlan()).toEqual(before);
  await f.t.run(({ db }) => db.patch("dayPlans", before._id, { focusIndexCount: undefined, focusIndexed: true }));
  expect(await readPlan()).toEqual(before);
});

test("a task edit reaches the last published day beyond 128 future blocks", async () => {
  const f = await fixture();
  const last = addLocalDays(f.date, 150);
  await f.t.run(async ({ db }) => {
    const original = (await db.query("timeBlocks").first())!;
    const taskId = "taskId" in original ? original.taskId : undefined;
    if (!taskId) throw new Error("missing fixture task");
    for (let i = 0; i < 130; i++) {
      const localDate = addLocalDays(last, i - 129);
      const startAt = Date.parse(localDate + "T12:00Z");
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId, publicId: "visit-" + i,
        timezone: "UTC", localDate, startAt, endAt: startAt + 60_000, origin: "manual", locked: false, ...recordVersion });
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: localDate, localDate,
        timezone: "UTC", source: "manual", publishedAt: Date.now(), focusTaskIds: [], ...recordVersion });
    }
  });
  await f.update({ priority: "urgent" });
  expect((await f.day(last)).dayPlan).toMatchObject({ needsReplan: true, revision: 2,
    reviewTasks: { items: [{ publicId: "changed" }], partial: false } });
  expect((await f.day(f.unrelatedDate)).dayPlan.needsReplan).toBe(false);
});

test("a long restored block marks every overlapping published local day up to its exclusive end", async () => {
  const f = await fixture();
  const start = addLocalDays(f.date, 28);
  const beforeStart = addLocalDays(start, -1);
  const last = addLocalDays(start, 19);
  const afterEnd = addLocalDays(last, 1);
  await f.t.run(async ({ db }) => {
    const original = (await db.query("timeBlocks").first())!;
    if (!("taskId" in original)) throw new Error("missing fixture task");
    await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: original.taskId, publicId: "restored",
      timezone: "UTC", localDate: start, startAt: Date.parse(start + "T00:30Z"), endAt: Date.parse(afterEnd + "T00:00Z"),
      origin: "manual", locked: true, ...recordVersion });
    for (const [localDate, timezone] of [[beforeStart, "America/Los_Angeles"], [last, "UTC"], [afterEnd, "UTC"]]) {
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: localDate, localDate, timezone,
        source: "manual", publishedAt: Date.now(), focusTaskIds: [], ...recordVersion });
    }
  });
  await f.update({ estimateMinutes: 45 });
  for (const date of [beforeStart, last]) {
    expect((await f.day(date)).dayPlan).toMatchObject({ needsReplan: true, revision: 2 });
  }
  expect((await f.day(afterEnd)).dayPlan).toMatchObject({ needsReplan: false, revision: 1 });
});

test("a new dated task needs no focus membership scan even before an existing workspace is backfilled", async () => {
  const f = await fixture();
  await f.t.run(async ({ db }) => {
    for (let i = 3; i <= 515; i++) {
      const localDate = addLocalDays(f.date, i);
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: localDate, localDate, timezone: "UTC",
        source: "manual", publishedAt: Date.now(), focusTaskIds: [], ...recordVersion });
    }
  });
  await f.create("newly-dated", { plannedDate: f.date });
  expect((await f.day(f.date)).dayPlan).toMatchObject({ revision: 2, needsReplan: true,
    reviewTasks: { items: [{ publicId: "newly-dated", title: "newly-dated" }] } });
  expect((await f.day(f.unrelatedDate)).dayPlan).toMatchObject({ revision: 1, needsReplan: false });
});

test("an inconclusive schedule check rolls back the task edit and permits an unrelated title edit", async () => {
  const f = await fixture();
  await f.t.run(async ({ db }) => {
    const original = (await db.query("timeBlocks").first())!;
    if (!("taskId" in original)) throw new Error("missing fixture task");
    for (let i = 0; i < 513; i++) {
      const localDate = addLocalDays(f.date, i % 33);
      const startAt = Date.parse(localDate + "T00:00Z") + Math.floor(i / 33) * 60_000;
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: original.taskId,
        publicId: "block-" + i, timezone: "UTC", localDate, startAt, endAt: startAt + 60_000,
        origin: "manual", locked: false, ...recordVersion });
    }
    for (let i = 3; i < 33; i++) {
      const localDate = addLocalDays(f.date, i);
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: localDate, localDate,
        timezone: "UTC", source: "manual", publishedAt: Date.now(), focusTaskIds: [], ...recordVersion });
    }
  });
  await expect(f.update({ estimateMinutes: 45 })).rejects.toMatchObject({
    data: expect.objectContaining({ code: "TASK_PLAN_REVIEW_LIMIT" }),
  });
  const saved = await f.t.run(async ({ db }) => ({
    task: await db.query("tasks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", f.workspaceId).eq("publicId", "changed")).unique(),
    activity: await db.query("activityEvents").first(),
    plan: await db.query("dayPlans").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", f.workspaceId).eq("localDate", f.date)).unique(),
  }));
  expect(saved.task).toMatchObject({ revision: 1, estimateMinutes: 30 });
  expect(saved.plan).toMatchObject({ revision: 1 });
  expect(saved.activity).toBeNull();
  await f.update({ title: "Renamed only" });
});

test("Today and both planning reads identify a changed task after completion", async () => {
  const f = await fixture();
  await f.update({ title: "Ship the planner", status: "done" });
  for (const plan of [await f.read(f.date), (await f.day(f.date)).dayPlan, (await f.context(f.date)).dayPlan]) {
    expect(plan.needsReplan).toBe(true);
    expect(plan.reviewTasks).toEqual({ items: [{ publicId: "changed", title: "Ship the planner" }], partial: false });
  }
});

test("review tasks preserve stored order and limit lookups when a flag cannot be resolved in the workspace", async () => {
  const f = await fixture();
  const planId = await f.t.run(async ({ db }) => {
    const other = await insertWorkspace(db, "other");
    await db.insert("tasks", taskRecord(other, "foreign", { title: "Confidential" }));
    for (let i = 1; i <= 9; i++) await db.insert("tasks", taskRecord(f.workspaceId, "task-" + i));
    return (await db.query("dayPlans").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", f.workspaceId).eq("localDate", f.date)).unique())!._id;
  });
  const setFlags = (staleTaskPublicIds: string[]) => f.t.run(({ db }) =>
    db.patch("dayPlans", planId, { staleTaskPublicIds, needsReplan: true }));
  const ordered = ["task-4", "task-2", "task-9", "task-7", "task-8", "task-3", "task-5", "task-6", "task-1"];
  await setFlags(["foreign", "missing", ordered[0], ...ordered]);
  const review = async () => (await f.day(f.date)).dayPlan.reviewTasks;
  expect(await review()).toEqual({ partial: true, items: ordered.slice(0, 7).map(id => ({ publicId: id, title: id })) });
  await setFlags(ordered);
  expect(await review()).toEqual({ partial: true, items: ordered.slice(0, 8).map(id => ({ publicId: id, title: id })) });
  await setFlags(["missing", "foreign"]);
  expect((await f.read(f.date)).reviewTasks).toEqual({ partial: true, items: [] });
  await setFlags([]);
  const generic = (await f.context(f.date)).dayPlan;
  expect(generic.needsReplan).toBe(true);
  expect(generic).not.toHaveProperty("reviewTasks");
});

test("non-planning edits leave existing plans current and a move marks both planned dates", async () => {
  const f = await fixture();
  await f.update({ title: "Renamed" });
  expect((await f.read(f.date)).needsReplan).toBe(false);
  await f.update({ plannedDate: f.unrelatedDate }, 2);
  for (const date of [f.date, f.unrelatedDate]) {
    expect((await f.context(date)).dayPlan).toMatchObject({ needsReplan: true, revision: 2 });
  }
});

test("adding work with a due date invalidates that published day", async () => {
  const f = await fixture();
  await f.create("new-deadline", { deadline: { kind: "instant", at: Date.parse(f.unrelatedDate + "T12:00:00Z") } });
  expect((await f.read(f.unrelatedDate)).needsReplan).toBe(true);
  expect((await f.read(f.date)).needsReplan).toBe(false);
});
