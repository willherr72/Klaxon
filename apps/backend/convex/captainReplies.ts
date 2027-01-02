import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v, type Infer } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, type DatabaseWriter } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import { answerCaptainArgs } from "./model/agentEndpoints";
import { requirePlanningOwner } from "./model/agentOperations";
import { ownerAutonomy, planningScope } from "./model/autonomy";
import { automaticImportsDeferred } from "./model/integrationCadenceJobs";
import { observationFor } from "./model/workStatus";

function stale(): never {
  throw new ConvexError("INVALID_STATE");
}

// Only the current assignment can receive an answer. Neither the phone nor
// the agent supplies a destination, a T3 request identifier or a new prompt.
async function pending(db: DatabaseWriter, workspaceId: Id<"workspaces">, userId: Id<"users">, questionId: string) {
  if (automaticImportsDeferred()) return stale();
  const link = await db.query("externalLinks").withIndex("by_workspace_dispatch", q =>
    q.eq("workspaceId", workspaceId).eq("t3Tracking.ownerId", userId).eq("t3Tracking.paused", undefined)
      .eq("t3Tracking.assignment.finished", false)).first();
  const assignment = link?.t3Tracking?.assignment;
  if (!link?.autoAssigned || link.removedAt !== undefined || link.provider !== "t3" ||
      !assignment?.captainQuestions || !assignment.runKey) return stale();
  const row = await observationFor(db, link._id);
  const question = row?.last?.question;
  if (!row || row.unavailableAt !== undefined || row.last?.state !== "needs_input" || !question ||
      question.id !== questionId) return stale();
  const task = await db.get("tasks", link.taskId);
  if (!task || task.status === "done" || task.status === "archived") return stale();
  const { policy } = await ownerAutonomy(db, workspaceId);
  const eligible = await planningScope(db, workspaceId, policy, [task], { activeProjectsOnly: true });
  if (!eligible(task)) return stale();
  return { task, link, runKey: assignment.runKey, row, question };
}

async function enqueue(db: DatabaseWriter, workspaceId: Id<"workspaces">, userId: Id<"users">,
  { taskPublicId, questionId, choice }: Infer<typeof answerCaptainArgs>, credentialId?: Id<"agentCredentials">) {
  const { task, row, question } = await pending(db, workspaceId, userId, questionId);
  if (task.publicId !== taskPublicId || !question.choices.includes(choice)) return stale();
  // The question itself is the idempotency key. A racing second answer
  // cannot replace the first, even after a desktop disconnects mid-send.
  if (row.reply && row.reply.choice !== choice) return stale();
  if (!row.reply) await db.patch("t3Observations", row._id, { reply: { state: "queued", choice, credentialId } });
  return { taskPublicId, questionId, choice, state: row.reply?.state ?? "queued" };
}

export const agentAnswer = internalMutation({
  args: { ...agentAuthArgs, workspacePublicId: v.string(), origin: v.optional(v.literal("mcp")), ...answerCaptainArgs.fields },
  handler: async ({ db }, args) => {
    const grant = await authorizeAgent(db, args, "captains:reply");
    requirePlanningOwner(grant);
    if (!grant.scopes.includes("planning:read")) throw new ConvexError("FORBIDDEN");
    return enqueue(db, grant.workspaceId, grant.userId, args, grant.credential._id);
  },
});

export const answer = mutation({
  args: { workspaceId: v.id("workspaces"), ...answerCaptainArgs.fields },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, args.workspaceId, userId, "manage");
    return enqueue(ctx.db, args.workspaceId, userId, args);
  },
});

const receipt = { workspaceId: v.id("workspaces"), publicId: v.string(), revision: v.number(),
  runKey: v.string(), questionId: v.string() };

export const claim = mutation({
  args: { ...receipt, projectId: v.id("projects") },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, args.workspaceId, userId, "manage");
    const { row, task, link, runKey } = await pending(ctx.db, args.workspaceId, userId, args.questionId);
    const reply = row.reply;
    if (link.publicId !== args.publicId || link.revision !== args.revision || runKey !== args.runKey ||
        reply?.state !== "queued" || task.projectId !== args.projectId) return null;
    if (reply.credentialId) {
      const credential = await ctx.db.get("agentCredentials", reply.credentialId);
      if (!credential || credential.workspaceId !== args.workspaceId || credential.userId !== userId ||
          credential.revokedAt !== undefined || credential.expiresAt <= Date.now() ||
          !credential.scopes.includes("planning:read") || !credential.scopes.includes("captains:reply")) {
        await ctx.db.patch("t3Observations", row._id, { reply: undefined });
        return null;
      }
    }
    await ctx.db.patch("t3Observations", row._id, { reply: { ...reply, state: "sending" } });
    return { choice: reply.choice };
  },
});

export const finish = mutation({
  args: { ...receipt, sent: v.boolean() },
  handler: async (ctx, args) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, args.workspaceId, userId, "manage");
    const { link, runKey, row } = await pending(ctx.db, args.workspaceId, userId, args.questionId);
    if (link.publicId !== args.publicId || link.revision !== args.revision || runKey !== args.runKey ||
        row.reply?.state !== "sending") return;
    await ctx.db.patch("t3Observations", row._id, { reply: { ...row.reply, state: args.sent ? "sent" : "uncertain" } });
  },
});
