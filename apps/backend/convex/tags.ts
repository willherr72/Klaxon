import { getAuthUserId } from "@convex-dev/auth/server";
import { makeFunctionReference } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { isPlanningTag } from "./model/taskTimeline";
import { checkRevision } from "./model/taskDomain";
import {
  addTag, publicTag, retagPage, tagByKey, tagByPublicId, tagColor, tagKey, tagList, tagListLimit, tagName,
} from "./model/taskTags";

const retagRef = makeFunctionReference<"mutation", { workspaceId: Id<"workspaces">; fromKey: string; tagPublicId: string;
  cursor: string | null }>("tags:retag");

/** The workspace's tags in list order, with their colors. */
export const list = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    return (await tagList(ctx.db, workspaceId)).slice(0, tagListLimit).map(publicTag);
  },
});

/** How many backlog tasks of one status a tagged read looks through, and how many it returns. */
const taggedScan = 2_000;
const taggedLimit = 100;

/**
 * The Backlog's tasks (Inbox and Waiting) that carry one tag, in backlog order. The Backlog pages through all tasks;
 * a tag picks out a few from many, so this read looks through each list in one go instead.
 */
export const tagged = query({
  args: { workspaceId: v.id("workspaces"), tag: v.string() },
  handler: async (ctx, { workspaceId, tag }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const key = tagKey(tag);
    const read = async (status: "inbox" | "waiting") => {
      const rows = await ctx.db.query("tasks").withIndex("by_workspace_status_backlog_rank", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).eq("tracksPullRequest", undefined)).take(taggedScan);
      const matches = rows.filter(task => task.tags?.some(name => tagKey(name) === key));
      return { items: matches.slice(0, taggedLimit).map(({ publicId, title, status, revision, priority, estimateMinutes,
        waitingPerson, followUpDate, plannedDate, tags }) => ({ publicId, title, status, revision, priority, estimateMinutes,
        waitingPerson, followUpDate, plannedDate, tags })), partial: matches.length > taggedLimit || rows.length === taggedScan };
    };
    const [inbox, waiting] = await Promise.all([read("inbox"), read("waiting")]);
    return { inbox: inbox.items, waiting: waiting.items, partial: inbox.partial || waiting.partial };
  },
});

const command = v.union(
  v.object({ kind: v.literal("create"), name: v.string(), color: v.optional(tagColor) }),
  v.object({ kind: v.literal("update"), publicId: v.string(), expectedRevision: v.number(),
    name: v.optional(v.string()), color: v.optional(tagColor) }),
  v.object({ kind: v.literal("delete"), publicId: v.string(), expectedRevision: v.number() }),
);

async function startRetag(ctx: MutationCtx, workspaceId: Id<"workspaces">, fromKey: string, tagPublicId: string) {
  await ctx.scheduler.runAfter(0, retagRef, { workspaceId, fromKey, tagPublicId, cursor: null });
}

/** Add, rename, recolor or delete one tag. A rename or delete reaches the tasks carrying the tag shortly after. */
export const apply = mutation({
  args: { workspaceId: v.id("workspaces"), command },
  handler: async (ctx, { workspaceId, command }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "write");
    const now = Date.now();
    if (command.kind === "create") {
      const name = tagName(command.name);
      if (await tagByKey(ctx.db, workspaceId, tagKey(name))) throw new ConvexError({ code: "ALREADY_EXISTS" });
      return publicTag(await addTag(ctx.db, workspaceId, name, now, command.color));
    }
    const tag = await tagByPublicId(ctx.db, workspaceId, command.publicId);
    if (!tag || isPlanningTag(tag.name)) throw new ConvexError({ code: "NOT_FOUND" });
    checkRevision(tag.revision, command.expectedRevision);
    if (command.kind === "delete") {
      await ctx.db.delete("taskTags", tag._id);
      await startRetag(ctx, workspaceId, tag.key, tag.publicId);
      return null;
    }
    const name = command.name === undefined ? tag.name : tagName(command.name);
    if (isPlanningTag(name)) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "name" });
    const key = tagKey(name);
    if (key !== tag.key && await tagByKey(ctx.db, workspaceId, key)) throw new ConvexError({ code: "ALREADY_EXISTS" });
    const color = command.color ?? tag.color;
    if (name === tag.name && color === tag.color) return publicTag(tag);
    const patch = { name, key, color, updatedAt: now, revision: tag.revision + 1 };
    await ctx.db.patch("taskTags", tag._id, patch);
    if (name !== tag.name) await startRetag(ctx, workspaceId, tag.key, tag.publicId);
    return publicTag({ ...tag, ...patch });
  },
});

export const retag = internalMutation({
  args: { workspaceId: v.id("workspaces"), fromKey: v.string(), tagPublicId: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    const cursor = await retagPage(ctx.db, args.workspaceId, args.fromKey, args.tagPublicId, args.cursor, Date.now());
    if (cursor !== null) await ctx.scheduler.runAfter(0, retagRef, { ...args, cursor });
  },
});
