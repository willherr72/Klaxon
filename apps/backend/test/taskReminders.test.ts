import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const date = Date.parse;
const reminders = anyApi.reminders;
const operation = () => ({ operationId: crypto.randomUUID() });

afterEach(() => vi.restoreAllMocks());

async function fixture(fields: Parameters<typeof taskRecord>[2] = {}) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/activity.ts": () => import("../convex/activity"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "call-bank", fields));
  });
  const scope = { workspaceId };
  const get = (publicId: string) => owner.query(reminders.get, { ...scope, publicId });
  const create = async (title: string, dueAt: number, extra: Record<string, unknown> = {}) => {
    const { targetPublicId } = await owner.mutation(reminders.create, { ...scope, ...operation(),
      reminder: { title, dueAt, taskPublicId: "call-bank", ...extra } });
    return get(targetPublicId);
  };
  const task = (publicId = "call-bank") => t.run(({ db }) => db.query("tasks").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique());
  const apply = async (command: Record<string, unknown>) => {
    const current = await task();
    return owner.mutation(anyApi.tasks.apply, { ...scope, ...operation(),
      command: { publicId: "call-bank", expectedRevision: current!.revision, ...command } });
  };
  const ringing = async () => (await owner.query(reminders.due, { ...scope, asOf: 8_640_000_000_000_000 - 1, limit: 100 })).items
    .map((item: { title: string }) => item.title).sort();
  return { t, owner, scope, get, create, task, apply, ringing };
}

test("finishing a task completes its open reminders and reopening brings back the same ones", async () => {
  const now = date("2027-02-01T15:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { t, owner, scope, get, create, apply, ringing } = await fixture();
  const once = await create("Call before noon", now + 60_000);
  const daily = await create("Daily nudge", now - 60_000, { recurrence: { kind: "daily" } });
  const answered = await create("Already handled", now + 120_000);
  await owner.mutation(reminders.complete, { ...scope, ...operation(), publicId: answered.publicId,
    expectedRevision: answered.revision, occurrencePublicId: answered.occurrence.publicId });
  await t.run(({ db }) => db.insert("tasks", taskRecord(scope.workspaceId, "other-task")));
  await owner.mutation(reminders.create, { ...scope, ...operation(),
    reminder: { title: "Other task", dueAt: now + 60_000, taskPublicId: "other-task" } });
  expect(await ringing()).toEqual(["Call before noon", "Daily nudge", "Other task"]);

  clock.mockReturnValue(now + 1_000);
  await apply({ kind: "task.update", patch: { status: "done" } });
  expect(await ringing()).toEqual(["Other task"]);
  expect(await get(once.publicId)).toMatchObject({ state: "completed", occurrence: null, revision: once.revision + 1 });
  expect(await get(daily.publicId)).toMatchObject({ state: "completed", occurrence: null, dueAt: daily.dueAt });

  clock.mockReturnValue(now + 2_000);
  await apply({ kind: "task.reopen" });
  expect(await ringing()).toEqual(["Call before noon", "Daily nudge", "Other task"]);
  const reopened = await get(once.publicId);
  expect(reopened).toMatchObject({ state: "pending", dueAt: once.dueAt, nextTriggerAt: once.dueAt, dormant: false });
  expect(reopened.occurrence.publicId).not.toBe(once.occurrence.publicId);
  expect(await get(answered.publicId)).toMatchObject({ state: "completed" });
});

test("undoing a completion in Activity, and archiving and restoring, follow the task too", async () => {
  const now = date("2027-02-01T15:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { owner, scope, create, apply, ringing } = await fixture();
  await create("Call before noon", now + 60_000);

  clock.mockReturnValue(now + 1_000);
  const done = await apply({ kind: "task.update", patch: { status: "done" } });
  expect(await ringing()).toEqual([]);
  clock.mockReturnValue(now + 2_000);
  await owner.mutation(anyApi.activity.undo, { ...scope, ...operation(), eventId: done.activityEventId, expectedRevision: done.revision });
  expect(await ringing()).toEqual(["Call before noon"]);

  clock.mockReturnValue(now + 3_000);
  await apply({ kind: "task.archive" });
  expect(await ringing()).toEqual([]);
  clock.mockReturnValue(now + 4_000);
  await apply({ kind: "task.restore" });
  expect(await ringing()).toEqual(["Call before noon"]);
});

test("a reminder changed after its task finished stays as it was left", async () => {
  const now = date("2027-02-01T15:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { owner, scope, get, create, apply, ringing } = await fixture();
  const reminder = await create("Call before noon", now + 60_000);
  clock.mockReturnValue(now + 1_000);
  await apply({ kind: "task.update", patch: { status: "done" } });
  const closed = await get(reminder.publicId);
  clock.mockReturnValue(now + 2_000);
  await owner.mutation(reminders.update, { ...scope, ...operation(), publicId: closed.publicId,
    expectedRevision: closed.revision, patch: { title: "Renamed after" } });
  await apply({ kind: "task.reopen" });
  expect(await ringing()).toEqual([]);
  expect(await get(reminder.publicId)).toMatchObject({ state: "completed", title: "Renamed after" });
});

test("on a repeating task a repeating reminder moves to the next instance and a one-time reminder ends", async () => {
  const now = date("2027-02-01T15:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { get, create, apply, task, ringing } = await fixture({ status: "ready", plannedDate: "2027-02-01", repeat: "daily" });
  const ahead = await create("Tomorrow's prompt", now + 3_600_000, { recurrence: { kind: "daily" } });
  const due = await create("Daily nudge", now - 60_000, { recurrence: { kind: "daily" } });
  const once = await create("Only today", now + 60_000);

  clock.mockReturnValue(now + 1_000);
  await apply({ kind: "task.update", patch: { status: "done" } });
  const successor = (await task())!.repeatSuccessorPublicId!;
  expect(successor).toBeTruthy();
  expect(await ringing()).toEqual(["Daily nudge", "Tomorrow's prompt"]);
  expect(await get(ahead.publicId)).toMatchObject({ state: "pending", taskPublicId: successor, revision: ahead.revision,
    occurrence: { publicId: ahead.occurrence.publicId } });
  expect(await get(due.publicId)).toMatchObject({ state: "pending", taskPublicId: successor, dueAt: due.dueAt + 86_400_000 });
  expect(await get(once.publicId)).toMatchObject({ state: "completed", taskPublicId: "call-bank" });
});

test("an imported reminder that was never activated stays dormant through the task's changes", async () => {
  const now = date("2027-02-01T15:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { t, scope, get, apply } = await fixture();
  await t.run(async ({ db }) => {
    const taskRow = await db.query("tasks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", scope.workspaceId).eq("publicId", "call-bank")).unique();
    await db.insert("reminders", { ...scope, ...recordVersion, publicId: "legacy", title: "legacy", state: "pending",
      priority: "normal", dueAt: now - 60_000, timezone: "UTC", taskId: taskRow!._id, source: { kind: "legacy", source: "v1" } });
  });
  clock.mockReturnValue(now + 1_000);
  await apply({ kind: "task.update", patch: { status: "done" } });
  expect(await get("legacy")).toMatchObject({ state: "pending", dormant: true, revision: 1 });
});
