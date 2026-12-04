import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { materializeOccurrence } from "../convex/model/reminderStore";
import { legacyImportFixture } from "./legacyImportFixture";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const movedTables = ["lanes", "tasks", "taskSteps", "captures", "reminders", "dayNotes"] as const;

async function backend() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/imports.ts": () => import("../convex/imports"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [ownerId, otherId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const other = t.withIdentity({ subject: otherId });
  const personal = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const planner: Id<"workspaces"> = personal._id;
  // The planner already has a default lane, a task and a note for a date the import also has.
  await t.run(async ({ db }) => {
    const base = { workspaceId: planner, createdAt: 1, updatedAt: 1, revision: 1 };
    const laneId = await db.insert("lanes", { ...base, publicId: "planner-lane", name: "Planner", rank: 0, isDefault: true });
    await db.insert("tasks", { ...base, publicId: "planner-task", title: "Planner task", status: "inbox", priority: "normal",
      rank: 1, laneId });
    await db.insert("dayNotes", { ...base, publicId: "planner-note", localDate: "2026-11-23", body: "Planner note" });
  });
  async function importCopy() {
    const { workspaceId } = await owner.mutation(anyApi.imports.createWorkspace,
      { workspaceId: planner, operationId: crypto.randomUUID() });
    await owner.mutation(anyApi.imports.apply,
      { workspaceId, operationId: crypto.randomUUID(), timezone: "America/Chicago", ...legacyImportFixture });
    const copy = (await t.run(({ db }) => db.get(workspaceId as Id<"workspaces">)))!;
    return copy;
  }
  async function move(publicId: string, as = owner) {
    for (let step = 0; step < 100; step++) {
      const result = await as.mutation(anyApi.imports.moveIntoPlanner, { workspacePublicId: publicId });
      if (result.done) return result;
    }
    throw new Error("The move did not finish");
  }
  const rows = (workspaceId: Id<"workspaces">) => t.run(async ({ db }) => {
    const scoped = { workspaceId, ids: <T extends { workspaceId: Id<"workspaces"> }>(list: T[]) => list.filter(row => row.workspaceId === workspaceId) };
    return {
      lanes: scoped.ids(await db.query("lanes").collect()),
      tasks: scoped.ids(await db.query("tasks").collect()),
      taskSteps: scoped.ids(await db.query("taskSteps").collect()),
      captures: scoped.ids(await db.query("captures").collect()),
      reminders: scoped.ids(await db.query("reminders").collect()),
      dayNotes: scoped.ids(await db.query("dayNotes").collect()),
    };
  });
  return { t, owner, other, ownerId, planner, personal, importCopy, move, rows };
}

test("a finished import moves into the planner, keeps its references and leaves no import workspace", async () => {
  const h = await backend();
  const copy = await h.importCopy();
  // A reminder turned on in the import workspace keeps alerting once it is in the planner.
  await h.t.run(async ({ db }) => {
    const alarm = (await db.query("reminders").withIndex("by_workspace_public_id", q => q.eq("workspaceId", copy._id))
      .collect()).find(row => row.title === "alarm")!;
    await db.patch(alarm._id, { nextTriggerAt: alarm.snoozeUntil ?? alarm.dueAt });
    await materializeOccurrence(db, (await db.get(alarm._id))!);
  });
  const imported = await h.rows(copy._id);

  const result = await h.move(copy.publicId);
  expect(result).toMatchObject({ done: true, moved: 12, skipped: 1, destinationPublicId: h.personal.publicId });

  const planner = await h.rows(h.planner);
  expect(planner.lanes.map(lane => [lane.name, lane.isDefault]).sort()).toEqual([["Planner", true], ["Todo", false], ["Work", false]]);
  expect(planner.tasks).toHaveLength(3);
  const ids = <T extends { _id: string }>(list: T[]) => list.map(row => row._id).sort();
  // Moved rows keep their IDs, so lanes, steps and reminders still point at the right rows.
  expect(ids(planner.tasks.filter(task => task.publicId !== "planner-task"))).toEqual(ids(imported.tasks));
  for (const task of imported.tasks) {
    expect(planner.lanes.some(lane => lane._id === task.laneId)).toBe(true);
  }
  expect(ids(planner.taskSteps)).toEqual(ids(imported.taskSteps));
  expect(planner.taskSteps.every(step => planner.tasks.some(task => task._id === step.taskId))).toBe(true);
  expect(planner.captures).toHaveLength(1);
  expect(planner.reminders).toHaveLength(4);
  expect(planner.dayNotes.map(note => [note.localDate, note.body]).sort()).toEqual([
    ["2024-02-29", ""], ["2026-11-23", "Planner note\n\nmañana 日本語"]]);

  await h.t.run(async ({ db }) => {
    expect(await db.get(copy._id)).toBeNull();
    expect(await db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", copy._id)).first()).toBeNull();
    for (const table of ["importRuns", "importMappings", "reminderOccurrences", ...movedTables] as const) {
      expect(await db.query(table).withIndex("by_workspace_public_id", q => q.eq("workspaceId", copy._id)).first()).toBeNull();
    }
    const alarm = (await db.query("reminders").withIndex("by_workspace_public_id", q => q.eq("workspaceId", h.planner))
      .collect()).find(row => row.title === "alarm")!;
    const occurrences = await db.query("reminderOccurrences").withIndex("by_workspace_reminder_due_at", q =>
      q.eq("workspaceId", h.planner).eq("reminderId", alarm._id)).collect();
    expect(occurrences.map(row => row.state)).toEqual(["snoozed"]);
    const event = await db.query("activityEvents").withIndex("by_workspace_created_at", q => q.eq("workspaceId", h.planner))
      .order("desc").first();
    expect(event).toMatchObject({ action: "legacy_import.move_into_planner", origin: "import", outcome: "applied" });
  });
  // A retry after the import workspace is gone reports the finished move.
  expect(await h.owner.mutation(anyApi.imports.moveIntoPlanner, { workspacePublicId: copy.publicId }))
    .toMatchObject({ done: true, destinationPublicId: h.personal.publicId });
});

test("moving the same Klaxon 1 data twice adds nothing the planner already has", async () => {
  const h = await backend();
  await h.move((await h.importCopy()).publicId);
  const before = await h.rows(h.planner);
  const second = await h.importCopy();
  expect(await h.move(second.publicId)).toMatchObject({ done: true, moved: 0, skipped: 13 });
  const after = await h.rows(h.planner);
  for (const table of movedTables) expect(after[table].map(row => row._id).sort()).toEqual(before[table].map(row => row._id).sort());
  expect(after.dayNotes.find(note => note.localDate === "2026-11-23")!.body).toBe("Planner note\n\nmañana 日本語");
  expect(await h.t.run(({ db }) => db.get(second._id))).toBeNull();
});

test("only the owner can move a finished import, and an unfinished import cannot move", async () => {
  const h = await backend();
  const copy = await h.importCopy();
  await expect(h.other.mutation(anyApi.imports.moveIntoPlanner, { workspacePublicId: copy.publicId })).rejects.toThrow();
  const { workspaceId } = await h.owner.mutation(anyApi.imports.createWorkspace,
    { workspaceId: h.planner, operationId: crypto.randomUUID() });
  const empty = (await h.t.run(({ db }) => db.get(workspaceId as Id<"workspaces">)))!;
  await expect(h.owner.mutation(anyApi.imports.moveIntoPlanner, { workspacePublicId: empty.publicId }))
    .rejects.toThrow(/LEGACY_MOVE_UNFINISHED/);
  // The planner itself is never moved.
  await expect(h.owner.mutation(anyApi.imports.moveIntoPlanner, { workspacePublicId: h.personal.publicId }))
    .rejects.toThrow(/LEGACY_IMPORT_WORKSPACE/);
  expect((await h.rows(copy._id)).tasks).toHaveLength(2);
});
