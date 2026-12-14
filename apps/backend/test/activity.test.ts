import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function activityFixture() {
  const t = convexTest({schema,modules:{
    "../convex/_generated/server.ts":()=>import("../convex/_generated/server"),
    "../convex/tasks.ts":()=>import("../convex/tasks"),
    "../convex/workspaces.ts":()=>import("../convex/workspaces"),
    "../convex/activity.ts":()=>import("../convex/activity"),
  }});
  const [a,b] = await t.run(async ({db}) => [await db.insert("users",{}),await db.insert("users",{})]);
  const alice = t.withIdentity({subject:a});
  const bob = t.withIdentity({subject:b});
  const {_id:workspaceId} = await alice.mutation(anyApi.workspaces.ensurePersonal,{});
  return {t, alice, bob, workspaceId};
}

test("activity supports replay-safe undo, checks the current revision, and scopes its private inverse", async () => {
  const { t, alice, bob, workspaceId } = await activityFixture();
  await t.run(({db}) => db.insert("tasks",{...taskRecord(workspaceId,"review"),title:"Private first title",status:"done"}));
  const change = (expectedRevision:number,title:string) => alice.mutation(anyApi.tasks.apply,{workspaceId,operationId:crypto.randomUUID(),
    command:{kind:"task.update",publicId:"review",expectedRevision,patch:{title,status:"ready"}}});
  const first = await change(1,"Review door");
  const options = {workspaceId,paginationOpts:{numItems:10,cursor:null}};
  const {page} = await alice.query(anyApi.activity.list,options);
  expect(page[0]).toMatchObject({action:"task.update",actor:"You",revision:2,undoEligible:true});
  expect(JSON.stringify(page)).not.toContain("Private first title");
  await expect(bob.query(anyApi.activity.list,options)).rejects.toThrow();
  const undo = {workspaceId,eventId:first.activityEventId,expectedRevision:2,operationId:crypto.randomUUID()};
  await expect(bob.mutation(anyApi.activity.undo,undo)).rejects.toThrow();
  const result = await alice.mutation(anyApi.activity.undo,undo);
  expect(await alice.mutation(anyApi.activity.undo,undo)).toEqual(result);
  const restored = await alice.query(anyApi.tasks.get,{workspaceId,publicId:"review"});
  expect(restored).toMatchObject({title:"Private first title",status:"done",revision:3});
  expect(restored.completedAt).toBeUndefined();
  const second = await change(3,"Later change");
  await change(4,"Keep this update");
  await expect(alice.mutation(anyApi.activity.undo,{...undo,eventId:second.activityEventId,expectedRevision:4,
    operationId:crypto.randomUUID()})).rejects.toThrow(/REVISION_CONFLICT/);
  expect((await alice.query(anyApi.tasks.get,{workspaceId,publicId:"review"})).title).toBe("Keep this update");
});

test("only the completion that creates a repeat occurrence has no single-task undo", async () => {
  const { t, alice, workspaceId } = await activityFixture();
  const publicId = "weekly";
  const id = await t.run(({db}) => db.insert("tasks", taskRecord(workspaceId, publicId, { plannedDate: "2030-01-01" })));
  const apply = (command: object) => alice.mutation(anyApi.tasks.apply, {
    workspaceId, operationId: crypto.randomUUID(), command: { publicId, ...command },
  });
  const undo = (eventId: string, expectedRevision: number) => alice.mutation(anyApi.activity.undo, {
    workspaceId, operationId: crypto.randomUUID(), eventId, expectedRevision,
  });
  const edit = await apply({ kind: "task.update", expectedRevision: 1, patch: { repeat: "weekly" } });
  await undo(edit.activityEventId, 2);
  expect((await t.run(({db}) => db.get(id)))?.repeat).toBeUndefined();
  await apply({ kind: "task.update", expectedRevision: 3, patch: { repeat: "weekly" } });
  const first = await apply({ kind: "task.update", expectedRevision: 4, patch: { status: "done" } });
  await expect(undo(first.activityEventId, 5)).rejects.toThrow("UNDO_UNAVAILABLE");
  const activity = await alice.query(anyApi.activity.list, { workspaceId, paginationOpts: { numItems: 20, cursor: null } });
  expect(activity.page.find((row: {revision: number}) => row.revision === 5)).toMatchObject({ undoEligible: false });
  expect(first).not.toHaveProperty("createdSuccessor");
  const children = () => t.run(async ({db}) => (await db.query("tasks").collect()).filter(row => row._id !== id));
  const originalChildren = await children();
  expect(originalChildren).toHaveLength(1);
  await apply({ kind: "task.reopen", expectedRevision: 5 });
  const second = await apply({ kind: "task.update", expectedRevision: 6, patch: { status: "done" } });
  await undo(second.activityEventId, 7);
  expect(await t.run(({db}) => db.get(id))).toMatchObject({ status: "ready", revision: 8 });
  expect(await children()).toEqual(originalChildren);
});

test("undo of reopen restores a completed repeat with no recorded successor without generating work", async () => {
  const { t, alice, workspaceId } = await activityFixture();
  const id = await t.run(({db}) => db.insert("tasks", taskRecord(workspaceId, "previous", {
    status: "done", repeat: "daily", plannedDate: "2030-01-01", completedAt: 42,
  })));
  const reopened = await alice.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.reopen", publicId: "previous", expectedRevision: 1 } });
  await alice.mutation(anyApi.activity.undo, { workspaceId, operationId: crypto.randomUUID(),
    eventId: reopened.activityEventId, expectedRevision: 2 });
  expect(await t.run(({db}) => db.get(id))).toMatchObject({ status: "done", completedAt: 42, revision: 3 });
  expect(await t.run(({db}) => db.query("tasks").collect())).toHaveLength(1);
});

test("undo restores a repeat rule that the owner cleared at completion", async () => {
  const { t, alice, workspaceId } = await activityFixture();
  const id = await t.run(({db}) => db.insert("tasks", taskRecord(workspaceId, "finish-series", {
    repeat: "weekly", plannedDate: "2030-01-01",
  })));
  const last = await alice.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.update", publicId: "finish-series", expectedRevision: 1, patch: {repeat: null, status: "done"} } });
  await alice.mutation(anyApi.activity.undo, { workspaceId, operationId: crypto.randomUUID(),
    eventId: last.activityEventId, expectedRevision: 2 });
  expect(await t.run(({db}) => db.get(id))).toMatchObject({ status: "ready", repeat: "weekly", revision: 3 });
  expect(await t.run(({db}) => db.query("tasks").collect())).toHaveLength(1);
});

test("task reads include project choices and Undo restores the assignment after a project move", async () => {
  const { t, alice, workspaceId } = await activityFixture();
  const apply = (command: object) => alice.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command });
  await apply({ kind: "project.create", publicId: "p", name: "Project", workstreams: ["Mechanical", "Firmware"] });
  const projectId = await t.run(async ({db}) => (await db.query("projects").unique())!._id);
  const publicId = "build";
  const read = () => alice.query(anyApi.tasks.get, { workspaceId, publicId, includeProjectWorkstreams: true });
  await apply({ kind: "task.create", publicId, title: "Build", projectId, workstream: "Mechanical" });
  const changed = await apply({ kind: "task.update", publicId, expectedRevision: 1, patch: { workstream: "Firmware" } });
  expect(await read()).toMatchObject({ workstream: "Firmware", projectWorkstreams: ["Mechanical", "Firmware"] });
  const undo = (eventId: string, expectedRevision: number) => alice.mutation(anyApi.activity.undo,
    { workspaceId, eventId, expectedRevision, operationId: crypto.randomUUID() });
  await undo(changed.activityEventId, 2);
  expect(await read()).toMatchObject({ workstream: "Mechanical" });
  const moved = await apply({ kind: "task.update", publicId, expectedRevision: 3, patch: { projectId: null } });
  expect(await read()).not.toHaveProperty("workstream");
  await undo(moved.activityEventId, 4);
  expect(await read()).toMatchObject({ projectId, workstream: "Mechanical" });
});
