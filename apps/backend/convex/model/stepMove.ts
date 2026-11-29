import { ConvexError, type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { stepPosition } from "./agentOrdering";
import { requireExpectedRevision, type OperationChange } from "./operations";
import { applyTaskDomainCommand, checkPublicId } from "./taskDomain";

export const adjacentStepMove = v.object({
  kind: v.literal("step.move"),
  publicId: v.string(),
  taskId: v.id("tasks"),
  expectedRevision: v.number(),
  direction: v.union(v.literal("up"), v.literal("down")),
  neighborPublicId: v.string(),
  expectedNeighborRevision: v.number(),
});

// The displayed order is rank then public ID. Both seeks read at most one row.
async function adjacent(db: DatabaseWriter, step: Doc<"taskSteps">, direction: "up" | "down") {
  const steps = db.query("taskSteps");
  const order = direction === "up" ? "desc" : "asc";
  const tied = await steps.withIndex("by_workspace_task_rank", q => {
    const sameRank = q.eq("workspaceId", step.workspaceId).eq("taskId", step.taskId).eq("rank", step.rank);
    return direction === "up" ? sameRank.lt("publicId", step.publicId) : sameRank.gt("publicId", step.publicId);
  }).order(order).first();
  if (tied) return tied;
  return steps.withIndex("by_workspace_task_rank", q => {
    const siblings = q.eq("workspaceId", step.workspaceId).eq("taskId", step.taskId);
    return direction === "up" ? siblings.lt("rank", step.rank) : siblings.gt("rank", step.rank);
  }).order(order).first();
}

export async function moveAdjacentStep(db: DatabaseWriter, workspaceId: Id<"workspaces">,
  command: Infer<typeof adjacentStepMove>, now: number): Promise<OperationChange> {
  const { publicId, taskId, expectedRevision, direction, neighborPublicId, expectedNeighborRevision } = command;
  checkPublicId(publicId);
  checkPublicId(neighborPublicId);
  if (!Number.isSafeInteger(expectedNeighborRevision) || expectedNeighborRevision < 1) {
    throw new ConvexError({ code: "INVALID_ARGUMENT", field: "expectedNeighborRevision" });
  }
  const step = await db.query("taskSteps").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
  const task = await db.get("tasks", taskId);
  if (!step || step.taskId !== taskId || !task || task.workspaceId !== workspaceId) throw new ConvexError({ code: "NOT_FOUND" });
  if (task.status === "archived") throw new ConvexError({ code: "INVALID_STATE" });
  requireExpectedRevision(expectedRevision, step.revision);
  const neighbor = await adjacent(db, step, direction);
  if (neighbor?.publicId !== neighborPublicId || neighbor.revision !== expectedNeighborRevision) {
    throw new ConvexError({ code: "ORDER_CHANGED" });
  }
  const before = direction === "up" ? neighbor : await adjacent(db, neighbor, "down");
  const { rank, orderChanges } = await stepPosition(db, task, publicId, before?.publicId, now);
  const change = await applyTaskDomainCommand(db, workspaceId, { kind: "step.update", publicId, expectedRevision, patch: { rank } });
  return { ...change, beforeRevision: expectedRevision, orderChanges,
    inverse: { command: { kind: "step.update", publicId, expectedRevision: change.revision, patch: { rank: step.rank } } } };
}
