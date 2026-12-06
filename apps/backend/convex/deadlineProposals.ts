import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import {
  decideDeadlineProposal, getAgentDeadlineProposal, getDeadlineProposalArgs, pendingDeadlineProposals, proposeAgentDeadlines,
  proposeDeadlinesArgs, setAgentDeadlines, setDeadlinesArgs,
} from "./model/deadlineProposals";

const credentialArgs = { ...agentAuthArgs, workspacePublicId: v.string() };
const decisionArgs = { workspaceId: v.id("workspaces"), publicId: v.string(), expectedRevision: v.number(),
  selected: v.array(v.string()), operationId: v.string() };

export const propose = internalMutation({
  args: { ...credentialArgs, ...proposeDeadlinesArgs.fields, origin: v.optional(v.literal("mcp")) },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) =>
    proposeAgentDeadlines(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:write"), args,
      origin ?? "api"),
});

export const set = internalMutation({
  args: { ...credentialArgs, ...setDeadlinesArgs.fields, origin: v.optional(v.literal("mcp")) },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) =>
    setAgentDeadlines(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "deadlines:write"), args,
      origin ?? "api"),
});

export const get = internalQuery({
  args: { ...credentialArgs, ...getDeadlineProposalArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) =>
    getAgentDeadlineProposal(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read"), args),
});

/** The owner's pending deadline proposals, for review on the Dot page. */
export const pending = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "read");
    if (workspace.ownerId !== userId) return [];
    return pendingDeadlineProposals(ctx.db, workspaceId, Date.now());
  },
});

export const approve = mutation({
  args: decisionArgs,
  handler: async (ctx, { workspaceId, ...args }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "write");
    return decideDeadlineProposal(ctx.db, workspace, userId, args, "approve");
  },
});

export const reject = mutation({
  args: decisionArgs,
  handler: async (ctx, { workspaceId, ...args }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "write");
    return decideDeadlineProposal(ctx.db, workspace, userId, { ...args, selected: [] }, "reject");
  },
});
