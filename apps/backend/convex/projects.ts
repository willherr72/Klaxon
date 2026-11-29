import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { boundedPage } from "./model/pagination";
import { classifyProjectArea, projectAreaFilter } from "./model/values";

function historicalProjects(db: DatabaseReader, workspaceId: Id<"workspaces">) {
  return db.query("projects").withIndex("by_workspace_area_rank", q =>
    q.eq("workspaceId", workspaceId).eq("areaBucket", undefined));
}

function publicProject({ areaBucket, ...project }: Doc<"projects">) {
  return project;
}

type Strategy = "rank" | "bucket";

function readAreaCursor(value: string | null | undefined, prefix: string) {
  if (value == null) return;
  for (const strategy of ["rank", "bucket"] as const) {
    const header = prefix + strategy + "/";
    if (value.startsWith(header)) return { strategy, raw: value.slice(header.length) };
  }
  throw new ConvexError({ paginationError: "InvalidCursor" });
}

export const list = query({
  args: { workspaceId: v.id("workspaces"), paginationOpts: paginationOptsValidator, area: v.optional(projectAreaFilter) },
  handler: async (ctx, { workspaceId, paginationOpts, area }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const options = boundedPage(paginationOpts);
    const ranked = ctx.db.query("projects").withIndex("by_workspace_rank", q => q.eq("workspaceId", workspaceId));
    if (area === undefined) {
      const result = await ranked.paginate(options);
      return { ...result, page: result.page.map(publicProject) };
    }
    // Keep continuation and split ranges on their original index if a backfill completes between reads.
    const prefix = workspaceId + "/" + area + "/";
    const start = readAreaCursor(options.cursor, prefix);
    const end = readAreaCursor(options.endCursor, prefix);
    if (start && end && start.strategy !== end.strategy) throw new ConvexError({ paginationError: "InvalidCursor" });
    const strategy: Strategy = start?.strategy ?? end?.strategy ??
      (await historicalProjects(ctx.db, workspaceId).first() ? "rank" : "bucket");
    const selected = strategy === "rank" ? ranked : ctx.db.query("projects").withIndex("by_workspace_area_rank", q =>
      q.eq("workspaceId", workspaceId).eq("areaBucket", area));
    const result = await selected.paginate({ ...options, cursor: start?.raw ?? null, endCursor: end?.raw });
    const page = strategy === "rank" ? result.page.filter(project => classifyProjectArea(project.area) === area) : result.page;
    const header = prefix + strategy + "/";
    return { ...result, page: page.map(publicProject), continueCursor: header + result.continueCursor,
      splitCursor: result.splitCursor == null ? result.splitCursor : header + result.splitCursor };
  },
});

export const backfillAreaIndex = internalMutation({
  args: { workspaceId: v.id("workspaces") },
  handler: async ({ db }, { workspaceId }) => {
    const batchSize = 50;
    const pending = await historicalProjects(db, workspaceId).take(batchSize + 1);
    const batch = pending.slice(0, batchSize);
    for (const project of batch) await db.patch(project._id, { areaBucket: classifyProjectArea(project.area) });
    return { updated: batch.length, hasMore: pending.length > batchSize };
  },
});
