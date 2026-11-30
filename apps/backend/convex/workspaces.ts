import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { authorize, ensurePersonalWorkspace, requireSessionUser } from "./model/access";
import { normalizeOperationId, requireExpectedRevision } from "./model/operations";
import { boundedPage } from "./model/pagination";

async function ownedWorkspace(db: QueryCtx["db"], workspaceId: Id<"workspaces">, userId: Id<"users">) {
  const { workspace, role } = await authorize(db, workspaceId, userId, "read");
  if (role !== "owner") throw new ConvexError("WORKSPACE_UNAVAILABLE");
  return workspace;
}

export const ensurePersonal = mutation({
  args: { openStartup: v.optional(v.boolean()) },
  handler: async (ctx, { openStartup }): Promise<Doc<"workspaces"> & { startupOverride?: true }> => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    if (openStartup) {
      const user = await ctx.db.get("users", userId);
      const selected = user?.startupPreference?.workspaceId;
      if (selected && selected !== user?.personalWorkspaceId) {
        return { ...await ownedWorkspace(ctx.db, selected, userId), startupOverride: true };
      }
    }
    return ensurePersonalWorkspace(ctx.db, userId);
  },
});

async function startupStatus(ctx: QueryCtx, workspaceId: Id<"workspaces">) {
  const userId = requireSessionUser(await getAuthUserId(ctx));
  await ownedWorkspace(ctx.db, workspaceId, userId);
  const user = await ctx.db.get("users", userId);
  if (!user) throw new ConvexError("UNAUTHENTICATED");
  return { userId, status: {
    revision: user.startupPreference?.revision ?? 0,
    isStartup: workspaceId === (user.startupPreference?.workspaceId ?? user.personalWorkspaceId),
    isPersonal: workspaceId === user.personalWorkspaceId,
  } };
}

const startupStatusValidator = v.object({ revision: v.number(), isStartup: v.boolean(), isPersonal: v.boolean() });

export const getStartupPreference = query({
  args: { workspaceId: v.id("workspaces") },
  returns: startupStatusValidator,
  handler: async (ctx, { workspaceId }) => (await startupStatus(ctx, workspaceId)).status,
});

export const setStartupPreference = mutation({
  args: { workspaceId: v.id("workspaces"), expectedRevision: v.number(), operationId: v.string() },
  returns: startupStatusValidator,
  handler: async (ctx, args) => {
    const { workspaceId, expectedRevision } = args;
    const { userId, status } = await startupStatus(ctx, workspaceId);
    const operationId = normalizeOperationId(args.operationId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new ConvexError({ code: "INVALID_ARGUMENT", message: "Expected revision must be a nonnegative safe integer" });
    }
    const receipt = await ctx.db.query("startupPreferenceReceipts").withIndex("by_owner_operation",
      q => q.eq("ownerId", userId).eq("operationId", operationId)).unique();
    if (receipt) {
      if (receipt.workspaceId !== workspaceId || receipt.expectedRevision !== expectedRevision) {
        throw new ConvexError({ code: "OPERATION_ID_CONFLICT" });
      }
      return { revision: receipt.expectedRevision + 1, isStartup: true, isPersonal: receipt.isPersonal };
    }
    requireExpectedRevision(expectedRevision, status.revision);
    const revision = status.revision + 1;
    await ctx.db.patch("users", userId, {
      startupPreference: status.isPersonal ? { revision } : { revision, workspaceId },
    });
    await ctx.db.insert("startupPreferenceReceipts", {
      ownerId: userId, operationId, workspaceId, expectedRevision, isPersonal: status.isPersonal,
    });
    return { revision, isStartup: true, isPersonal: status.isPersonal };
  },
});

export const getOwned = query({
  args: { publicId: v.string() },
  handler: async (ctx, { publicId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const workspace = await ctx.db.query("workspaces").withIndex("by_public_id",
      q => q.eq("publicId", publicId)).unique();
    if (!workspace || workspace.ownerId !== userId) throw new ConvexError("WORKSPACE_UNAVAILABLE");
    return (await authorize(ctx.db, workspace._id, userId, "manage")).workspace;
  },
});

export const list = query({
  args: { paginationOpts: paginationOptsValidator, includeRehearsals: v.optional(v.boolean()) },
  handler: async (ctx, { paginationOpts, includeRehearsals }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const user = includeRehearsals ? await ctx.db.get("users", userId) : null;
    const startupId = user?.startupPreference?.workspaceId ?? user?.personalWorkspaceId;
    const memberships = await ctx.db.query("memberships").withIndex("by_user_workspace",
      q => q.eq("userId", userId)).paginate(boundedPage(paginationOpts));
    const page = await Promise.all(memberships.page.map(async membership => {
      const workspace = await ctx.db.get("workspaces", membership.workspaceId);
      if (!workspace || (membership.role === "owner") !== (workspace.ownerId === userId)) {
        throw new ConvexError("WORKSPACE_UNAVAILABLE");
      }
      const row = { _id: workspace._id, publicId: workspace.publicId, name: workspace.name, role: membership.role,
        ...(workspace._id === startupId && membership.role === "owner" ? { isStartup: true } : {}) };
      if (includeRehearsals && workspace.legacyImport && membership.role === "owner") {
        const run = await ctx.db.query("importRuns").withIndex("by_workspace_created_at",
          q => q.eq("workspaceId", workspace._id)).order("desc").first();
        if (run?.format === "legacy_sqlite") {
          return { ...row, rehearsal: { manifestHash: run.archiveHash, timezone: run.destinationTimezone, createdAt: run.createdAt, state: run.state } };
        }
      }
      return row;
    }));
    return { ...memberships, page };
  },
});
