import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function fixture(names = ["a", "b", "c", "d"]) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/activity.ts": () => import("../convex/activity"),
  } });
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const taskId = await t.run(async ({ db }) => {
    const id = await db.insert("tasks", taskRecord(workspaceId, "calibrate"));
    for (const publicId of names) await db.insert("taskSteps", { ...recordVersion, workspaceId, taskId: id,
      publicId, title: "Step " + publicId, completed: false, rank: 0 });
    return id;
  });
  const rows = () => t.run(({ db }) => db.query("taskSteps").withIndex("by_workspace_task_rank", q =>
    q.eq("workspaceId", workspaceId).eq("taskId", taskId)).collect());
  const request = (publicId: string, direction: "up" | "down", neighborPublicId: string) => ({
    workspaceId, operationId: crypto.randomUUID(), command: { kind: "step.move", publicId, direction, neighborPublicId,
      taskId, expectedRevision: 1, expectedNeighborRevision: 1 },
  });
  return { t, owner, workspaceId, taskId, rows, request };
}

test.each([
  ["b", "down", "c"], ["c", "up", "b"],
] as const)("moving tied step %s %s displaces only its observed neighbor and can be replayed and undone", async (id, direction, adjacent) => {
  const { owner, workspaceId, rows, request } = await fixture();
  const args = request(id, direction, adjacent);
  const receipt = await owner.mutation(anyApi.tasks.apply, args);
  expect(await owner.mutation(anyApi.tasks.apply, args)).toEqual(receipt);
  await expect(owner.mutation(anyApi.tasks.apply, { ...args, command: { ...args.command, direction: direction === "up" ? "down" : "up" } }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  expect((await rows()).map(row => row.publicId)).toEqual(["a", "c", "b", "d"]);
  const events = await owner.query(anyApi.activity.list, { workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(events.page).toHaveLength(1);
  expect(events.page[0]).toMatchObject({ action: "step.move", actor: "You", undoEligible: true, revision: 2 });
  await owner.mutation(anyApi.activity.undo, { workspaceId, operationId: crypto.randomUUID(), eventId: receipt.activityEventId, expectedRevision: 2 });
  expect((await rows()).map(row => [row.publicId, row.rank])).toEqual(["a", "b", "c", "d"].map(name => [name, 0]));
});

test("an order change, stale revision, missing neighbor, or inaccessible parent produces no edits", async () => {
  const { t, owner, workspaceId, taskId, rows, request } = await fixture();
  const args = request("b", "down", "c");
  const otherTask = await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "different-parent")));
  for (const [patch, expected] of [
    [{ neighborPublicId: "d" }, /ORDER_CHANGED/], [{ neighborPublicId: "removed" }, /ORDER_CHANGED/],
    [{ expectedNeighborRevision: 2 }, /ORDER_CHANGED/], [{ expectedRevision: 2 }, /REVISION_CONFLICT/],
    [{ taskId: otherTask }, /NOT_FOUND/],
  ] as const) {
    await expect(owner.mutation(anyApi.tasks.apply, { ...args, command: { ...args.command, ...patch } })).rejects.toThrow(expected);
  }
  await expect(t.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/UNAUTHENTICATED/);
  const other = t.withIdentity({ subject: await t.run(({ db }) => db.insert("users", {})) });
  await expect(other.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await t.run(({ db }) => db.patch(taskId, { status: "archived" }));
  await expect(owner.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/INVALID_STATE/);
  expect((await rows()).every(row => row.rank === 0 && row.revision === 1)).toBe(true);
  expect(await t.run(({ db }) => db.query("activityEvents").collect())).toEqual([]);
});

test("a dense tie group exceeding the rebalance limit preserves every row and receipt", async () => {
  const { t, owner, rows, request } = await fixture(Array.from({ length: 260 }, (_, n) => n.toString().padStart(3, "0")));
  const before = await rows();
  await expect(owner.mutation(anyApi.tasks.apply, request("001", "down", "002"))).rejects.toThrow(/ORDER_RANGE_LIMIT/);
  expect(await rows()).toEqual(before);
  expect(await t.run(({ db }) => db.query("operationReceipts").collect())).toEqual([]);
});

test("a new intervening step or deletion of the observed neighbor invalidates the reviewed move", async () => {
  const { t, owner, workspaceId, taskId, rows, request } = await fixture(["a", "c", "d"]);
  const args = request("a", "down", "c");
  await owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "step.create", taskId, publicId: "b", rank: 0, title: "Review" } });
  const inserted = await rows();
  await expect(owner.mutation(anyApi.tasks.apply, args)).rejects.toThrow(/ORDER_CHANGED/);
  expect(await rows()).toEqual(inserted);
  const currentMove = request("a", "down", "b");
  await owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "step.delete", publicId: "b", expectedRevision: 1 } });
  await expect(owner.mutation(anyApi.tasks.apply, currentMove)).rejects.toThrow(/ORDER_CHANGED/);
  expect(await t.run(({ db }) => db.query("operationReceipts").collect())).toHaveLength(2);
});

test("undo preserves an archived parent and a later edit to a rebalanced sibling", async () => {
  const { t, owner, workspaceId, taskId, rows, request } = await fixture();
  const receipt = await owner.mutation(anyApi.tasks.apply, request("c", "up", "b"));
  const undo = { workspaceId, operationId: crypto.randomUUID(), eventId: receipt.activityEventId, expectedRevision: 2 };
  const afterMove = await rows();
  await t.run(({ db }) => db.patch(taskId, { status: "archived" }));
  await expect(owner.mutation(anyApi.activity.undo, undo)).rejects.toThrow(/INVALID_STATE/);
  expect(await rows()).toEqual(afterMove);
  await t.run(({ db }) => db.patch(taskId, { status: "ready" }));
  const sibling = afterMove.find(row => row.publicId !== "c" && row.revision > 1)!;
  await owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "step.update", publicId: sibling.publicId, expectedRevision: sibling.revision, patch: { title: "Edited" } } });
  const afterEdit = await rows();
  await expect(owner.mutation(anyApi.activity.undo, undo)).rejects.toThrow(/REVISION_CONFLICT/);
  expect(await rows()).toEqual(afterEdit);
});
