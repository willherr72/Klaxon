import { defineTable } from "convex/server";
import { v } from "convex/values";
import { deadline, instant } from "./values";

const maybeDeadline = v.union(v.null(), deadline);
const outcome = v.union(v.literal("applied"), v.literal("stale"), v.literal("not_selected"));

/** Deadline changes an agent proposed for the owner to approve in Klaxon (model/deadlineProposals.ts). */
export const deadlineProposalTables = {
  deadlineProposals: defineTable({
    workspaceId: v.id("workspaces"),
    publicId: v.string(),
    credentialId: v.id("agentCredentials"),
    reason: v.string(),
    state: v.union(v.literal("pending"), v.literal("approved"), v.literal("rejected")),
    items: v.array(v.object({
      taskId: v.id("tasks"),
      taskPublicId: v.string(),
      /** The task revision and deadline Dot saw. An item applies only while both still hold. */
      expectedRevision: v.number(),
      before: maybeDeadline,
      after: maybeDeadline,
      /** Why a reviewer might trust or doubt the change, read from the task when proposed. */
      signals: v.array(v.string()),
      /** Pre-selected for the owner: only an imported placeholder being cleared. */
      recommended: v.boolean(),
    })),
    decision: v.optional(v.object({
      userId: v.id("users"),
      at: instant,
      operationId: v.string(),
      results: v.array(v.object({ taskPublicId: v.string(), outcome, activityEventId: v.optional(v.id("activityEvents")) })),
    })),
    expiresAt: instant,
    createdAt: instant,
    updatedAt: instant,
    revision: v.number(),
  })
    .index("by_workspace_public_id", ["workspaceId", "publicId"])
    .index("by_workspace_state_created", ["workspaceId", "state", "createdAt"]),
};
