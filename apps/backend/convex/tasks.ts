import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { runOperation } from "./model/operations";
import { listTasks, taskByPublicId } from "./model/reads";
import { applyTaskDomainCommand, taskDomainCommand } from "./model/taskDomain";
import { taskStatus } from "./model/values";
import { taskInverse } from "./model/taskUndo";
import { adjacentStepMove, moveAdjacentStep } from "./model/stepMove";

const filterValidator = v.union(
  v.object({ kind: v.literal("status"), status: taskStatus }),
  v.object({ kind: v.literal("rankedStatus"), status: taskStatus }),
  v.object({ kind: v.literal("backlog"), status: taskStatus }),
  v.object({ kind: v.literal("planned"), from: v.string(), until: v.string() }),
  v.object({ kind: v.literal("deadlineDate"), from: v.string(), until: v.string() }),
  v.object({ kind: v.literal("deadlineInstant"), from: v.number(), until: v.number() }),
  v.object({ kind: v.literal("project"), projectId: v.id("projects") }),
);

export const list = query({
  args: { workspaceId: v.id("workspaces"), filter: filterValidator, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, filter, paginationOpts }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    return listTasks(ctx.db, workspaceId, filter, paginationOpts);
  },
});

export const get = query({
  args: { workspaceId: v.id("workspaces"), publicId: v.string(), includeProjectWorkstreams: v.optional(v.boolean()) },
  handler: async (ctx, { workspaceId, publicId, includeProjectWorkstreams }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const task = await taskByPublicId(ctx.db, workspaceId, publicId);
    if (!includeProjectWorkstreams || !task?.projectId) return task;
    // The project may be outside the first page of the task editor’s project picker.
    const project = await ctx.db.get("projects", task.projectId);
    if (project?.workspaceId !== workspaceId) return task;
    return { ...task, projectWorkstreams: project.workstreams, projectArchived: project.archivedAt !== undefined };
  },
});

export const apply = mutation({
  args: { workspaceId: v.id("workspaces"), operationId: v.string(), command: v.union(taskDomainCommand, adjacentStepMove) },
  handler: async (ctx, { workspaceId, operationId, command }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "write");
    const expectedRevision = "expectedRevision" in command ? command.expectedRevision : undefined;
    return runOperation(ctx.db, {
      workspace, actor: { kind: "user", userId }, origin: "app", action: command.kind,
      operationId, targetPublicId: command.publicId, expectedRevision, input: command,
      hasLongText: (command.kind === "task.create" && typeof command.description === "string")
        || (command.kind === "task.update" && typeof command.patch.description === "string"),
    }, async ({db, now}) => {
      if (command.kind === "step.move") return moveAdjacentStep(db, workspaceId, command, now);
      const before = expectedRevision !== undefined && command.kind.startsWith("task.")
        ? await taskByPublicId(db,workspaceId,command.publicId) : null;
      const { createdSuccessor, ...change } = await applyTaskDomainCommand(db,workspaceId,command,{scheduler:ctx});
      return {...change,beforeRevision:expectedRevision,
        inverse:before && !createdSuccessor ? taskInverse(before,command,change.revision) : undefined};
    });
  },
});
