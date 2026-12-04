import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { mutation, query, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { authorize, requireSessionUser } from "./model/access";
import { decodeBatchedLegacyArchive, decodeLegacyArchive, legacyError, type LegacyArchive } from "./model/legacyImportFormat";
import { existingLegacyRun, writeLegacyArchive } from "./model/legacyImportStore";
import { finishedMove, moveLegacyImportStep } from "./model/legacyMove";
import { runOperation, type OperationRequest } from "./model/operations";
import { boundedPage } from "./model/pagination";
import { beginLegacyRehearsal, continueLegacyRehearsal, discardLegacyRehearsal, progress, progressValidator } from "./model/legacyRehearsal";

async function createDestination(db: MutationCtx["db"], source: Doc<"workspaces">, userId: Id<"users">,
  request: Pick<OperationRequest, "operationId" | "action" | "input">) {
  const operation = await runOperation(db, {
    workspace: source, actor: { kind: "user", userId }, origin: "import", ...request,
  }, async ({ db, now }) => {
    const version = { revision: 1, createdAt: now, updatedAt: now };
    const publicId = crypto.randomUUID();
    const targetId = await db.insert("workspaces", {
      ...version, ownerId: userId, name: "Legacy import rehearsal", publicId, legacyImport: true,
    });
    await db.insert("memberships", {
      ...version, workspaceId: targetId, userId, role: "owner", publicId: crypto.randomUUID(),
    });
    return { target: { kind: "workspace", id: targetId }, targetPublicId: publicId, revision: 1 };
  });
  const target = await db.query("workspaces").withIndex("by_public_id", q =>
    q.eq("publicId", operation.targetPublicId)).unique();
  if (!target) legacyError("LEGACY_IMPORT_WORKSPACE");
  const { workspace } = await authorize(db, target._id, userId, "manage");
  if (!workspace.legacyImport) legacyError("LEGACY_IMPORT_WORKSPACE");
  return workspace;
}

async function applyArchive(db: MutationCtx["db"], workspace: Doc<"workspaces">, userId: Id<"users">,
  operationId: string, archive: LegacyArchive) {
  const workspaceId = workspace._id;
  const operation = await runOperation(db, {
    workspace, actor: { kind: "user", userId }, origin: "import", action: "legacy_import.apply",
    operationId, input: { archiveHash: archive.archiveHash, timezone: archive.timezone },
  }, async ({ db, now }) => {
    const previous = await existingLegacyRun(db, workspaceId, archive);
    const run = previous ? { id: previous._id, publicId: previous.publicId, revision: previous.revision }
      : await writeLegacyArchive(db, workspaceId, userId, archive, now);
    return { target: { kind: "import_run", id: run.id }, targetPublicId: run.publicId, revision: run.revision };
  });
  const run = await db.query("importRuns").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", operation.targetPublicId)).unique();
  if (!run) throw new Error("Legacy import operation is missing its run");
  return run;
}

export const createWorkspace = mutation({
  args: { workspaceId: v.id("workspaces"), operationId: v.string() },
  handler: async (ctx, { workspaceId, operationId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    const target = await createDestination(ctx.db, workspace, userId, {
      action: "legacy_import.create_workspace", operationId, input: {},
    });
    return { workspaceId: target._id, workspacePublicId: target.publicId };
  },
});

const archiveArgs = {
  workspaceId: v.id("workspaces"), operationId: v.string(), timezone: v.string(),
  manifest: v.string(), projection: v.string(), report: v.string(),
};

export const apply = mutation({
  args: archiveArgs,
  handler: async (ctx, { workspaceId, operationId, ...artifacts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    if (!workspace.legacyImport) legacyError("LEGACY_IMPORT_WORKSPACE");
    return applyArchive(ctx.db, workspace, userId, operationId, await decodeLegacyArchive(artifacts));
  },
});

export const rehearse = mutation({
  args: archiveArgs,
  returns: v.object({ workspacePublicId: v.string(), runPublicId: v.string() }),
  handler: async (ctx, { workspaceId, operationId, ...artifacts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    const archive = await decodeLegacyArchive(artifacts);
    const target = await createDestination(ctx.db, workspace, userId, {
      action: "legacy_import.rehearse", operationId, input: { archiveHash: archive.archiveHash, timezone: artifacts.timezone },
    });
    const run = await applyArchive(ctx.db, target, userId, operationId, archive);
    return { workspacePublicId: target.publicId, runPublicId: run.publicId };
  },
});

export const beginRehearsal = mutation({
  args: archiveArgs,
  returns: progressValidator,
  handler: async (ctx, { workspaceId, operationId, ...artifacts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    const archive = await decodeBatchedLegacyArchive(artifacts);
    return beginLegacyRehearsal(ctx.db, workspace, userId, operationId, artifacts.timezone, archive);
  },
});

export const continueRehearsal = mutation({
  args: { workspaceId: v.id("workspaces"), operationId: v.string(), expectedBatch: v.number() },
  returns: progressValidator,
  handler: async (ctx, { workspaceId, operationId, expectedBatch }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    return continueLegacyRehearsal(ctx.db, workspaceId, userId, operationId, expectedBatch);
  },
});

export const discardRehearsal = mutation({
  args: { workspaceId: v.id("workspaces"), operationId: v.string(), expectedBatch: v.number(), expectedCleanupStep: v.number() },
  returns: v.object({ discarded: v.boolean(), cleanupStep: v.number() }),
  handler: async (ctx, { workspaceId, operationId, expectedBatch, expectedCleanupStep }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    return discardLegacyRehearsal(ctx.db, workspace, userId, operationId, expectedBatch, expectedCleanupStep);
  },
});

export const pendingRehearsals = query({
  args: { workspaceId: v.id("workspaces"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, paginationOpts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    const result = await ctx.db.query("legacyRehearsals").withIndex("by_source_owner_complete",
      q => q.eq("sourceWorkspaceId", workspaceId).eq("ownerId", userId).eq("complete", false))
      .order("desc").paginate(boundedPage(paginationOpts));
    return { ...result, page: result.page.map(job => ({
      ...progress(job), operationId: job.operationId, manifestHash: job.manifestHash, timezone: job.timezone,
      ...(job.cleanupStep === undefined ? {} : { cleanupStep: job.cleanupStep }),
    })) };
  },
});

export const reviewSummary = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    if (!workspace.legacyImport) return null;
    const run = await ctx.db.query("importRuns").withIndex("by_workspace_created_at",
      q => q.eq("workspaceId", workspaceId)).order("desc").first();
    if (!run) return null;
    const { publicId, state, destinationTimezone, counts, errors, archiveHash } = run;
    return { publicId, state, destinationTimezone, counts, errors, archiveHash };
  },
});

export const get = query({
  args: { workspaceId: v.id("workspaces"), publicId: v.string() },
  handler: async (ctx, { workspaceId, publicId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    if (!workspace.legacyImport) legacyError("LEGACY_IMPORT_WORKSPACE");
    return ctx.db.query("importRuns").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
  },
});

export const listHolds = query({
  args: {
    workspaceId: v.id("workspaces"), state: v.union(v.literal("quarantined"), v.literal("divergent"), v.literal("deleted")),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, { workspaceId, state, paginationOpts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
    if (!workspace.legacyImport) legacyError("LEGACY_IMPORT_WORKSPACE");
    return ctx.db.query("importMappings").withIndex("by_workspace_state", q =>
      q.eq("workspaceId", workspaceId).eq("state", state)).paginate(boundedPage(paginationOpts));
  },
});

/**
 * Moves a finished Klaxon 1 import into the owner's planner, one bounded step per call.
 * Call with the import workspace's public ID until it returns done. The import workspace is
 * deleted by the last step; a call after that reports the finished move.
 */
export const moveIntoPlanner = mutation({
  args: { workspacePublicId: v.string() },
  handler: async (ctx, { workspacePublicId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const source = await ctx.db.query("workspaces").withIndex("by_public_id", q => q.eq("publicId", workspacePublicId)).unique();
    if (!source) {
      const finished = await finishedMove(ctx.db, userId, workspacePublicId);
      if (finished) return finished;
      legacyError("LEGACY_IMPORT_WORKSPACE");
    }
    const { workspace } = await authorize(ctx.db, source._id, userId, "manage");
    return moveLegacyImportStep(ctx, workspace, userId);
  },
});
