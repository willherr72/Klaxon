import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { runOperation } from "./model/operations";
import { boundedPage } from "./model/pagination";
import { addReference, linkByPublicId, referenceFields } from "./model/referenceStore";
import { backedGithubSource, refreshSources, refreshStatus, selectRefreshSource } from "./model/githubRefresh";
import { pullRequestSummary } from "./model/githubPullRequest";
import { canReadLinearMirror } from "./model/connectionPolicy";
import { parseObsidianNote } from "./model/obsidianNoteUri";
import { checkPublicId, checkRevision } from "./model/taskDomain";

const scope = { workspaceId: v.id("workspaces"), taskId: v.id("tasks") };
const reference = { url: v.string(), label: v.optional(v.string()) };

function editable(link: Doc<"externalLinks">) {
  if (link.relationship !== "reference" || link.connectionId) return false;
  if (link.provider === "obsidian") return !link.externalObjectId && !!parseObsidianNote(link.canonicalUrl ?? "");
  return link.provider === "url" || link.provider === "t3";
}

async function requireTask(db: DatabaseReader, workspaceId: Id<"workspaces">, taskId: Id<"tasks">) {
  const task = await db.get("tasks", taskId);
  if (!task || task.workspaceId !== workspaceId) throw new ConvexError({ code: "NOT_FOUND" });
  return task;
}

export const list = query({
  args: { ...scope, paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, taskId, paginationOpts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { role } = await authorize(ctx.db, workspaceId, userId, "read");
    const task = await requireTask(ctx.db, workspaceId, taskId);
    const result = await ctx.db.query("externalLinks").withIndex("by_workspace_removed_task", q =>
      q.eq("workspaceId", workspaceId).eq("removedAt", undefined).eq("taskId", taskId)).paginate(boundedPage(paginationOpts));
    const connectionIds = new Set<Id<"integrationConnections">>();
    if (role === "owner") {
      for (const link of result.page) {
        if (link.githubPullRequest) connectionIds.add(link.githubPullRequest.connectionId);
        if (link.provider === "linear" && link.relationship === "managed_mirror" && link.connectionId) connectionIds.add(link.connectionId);
      }
    }
    const githubSources = role === "owner" && task.status !== "archived"
      ? await refreshSources(ctx.db, workspaceId, userId, result.page) : [];
    const refreshable = new Map(githubSources.map(source => [source._id, source]));
    const connections = new Map(await Promise.all(Array.from(connectionIds, async id => {
      const verified = refreshable.get(id);
      if (verified) return [id, verified] as const;
      const source = await ctx.db.get("integrationConnections", id);
      if (source?.provider === "github" && source.state === "active" && source.userId === userId && source.workspaceId === workspaceId) {
        return [id, await backedGithubSource(ctx.db, source)] as const;
      }
      if (source?.provider === "linear" && !await canReadLinearMirror(ctx.db, source, workspaceId, userId)) return [id, null] as const;
      return [id, source] as const;
    })));
    return { ...result, page: await Promise.all(result.page.map(async link => {
      const { publicId, revision, relationship, provider, canonicalUrl, label, externalObjectId } = link;
      const identity = { publicId, revision, relationship, provider, editable: editable(link) };
      if (provider === "linear" && relationship === "managed_mirror") {
        const source = link.connectionId && connections.get(link.connectionId);
        if (source?.provider !== "linear") return identity;
        const { title, status, priority, deadlineDate } = link.cached ?? {};
        return { ...identity, canonicalUrl, label, externalObjectId,
          linearIssue: { title, status, priority, deadlineDate, refreshedAt: link.refreshedAt, connectionState: source.state } };
      }
      const connection = link.githubPullRequest && connections.get(link.githubPullRequest.connectionId);
      const pr = connection?.userId === userId ? pullRequestSummary(link, connection) : null;
      const selected = selectRefreshSource(link, githubSources, connection);
      return { ...identity, canonicalUrl, label, externalObjectId,
        ...(selected ? {githubRefresh: await refreshStatus(ctx.db, link, selected.connection, selected.repository, Date.now())} : {}),
        ...(pr ? {pullRequest: pr} : {}) };
    })) };
  },
});

export const apply = mutation({
  args: { ...scope, operationId: v.string(), command: v.union(
    v.object({ kind: v.literal("link.add"), publicId: v.string(), ...reference }),
    v.object({ kind: v.literal("link.edit"), publicId: v.string(), expectedRevision: v.number(), ...reference }),
    v.object({ kind: v.literal("link.remove"), publicId: v.string(), expectedRevision: v.number() }),
  ) },
  handler: async (ctx, { workspaceId, taskId, operationId, command }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "write");
    const task = await requireTask(ctx.db, workspaceId, taskId);
    checkPublicId(command.publicId);
    const expectedRevision = "expectedRevision" in command ? command.expectedRevision : undefined;
    return runOperation(ctx.db, {
      workspace, actor: { kind: "user", userId }, origin: "app", action: command.kind,
      targetPublicId: command.publicId, operationId, expectedRevision, input: { taskId, command },
    }, async ({ db, now }) => {
      const targetPublicId = command.publicId;
      if (command.kind === "link.add") return addReference(db, task, command, now, true);
      if (task.status === "archived") throw new ConvexError({ code: "INVALID_STATE" });
      const link = await linkByPublicId(db, workspaceId, targetPublicId);
      if (!link || link.taskId !== taskId || link.removedAt !== undefined) throw new ConvexError({ code: "NOT_FOUND" });
      if (!editable(link)) throw new ConvexError({ code: "MANAGED_LINK" });
      checkRevision(link.revision, command.expectedRevision);
      const revision = link.revision + 1;
      const fields = command.kind === "link.remove" ? { removedAt: now, githubPrKey: undefined } : referenceFields(command, true);
      const changedTarget = command.kind === "link.remove" || fields.githubPrKey !== link.githubPrKey;
      await db.patch("externalLinks", link._id, { ...fields, ...(changedTarget ? { githubPullRequest: undefined, githubRefreshJob: undefined } : {}),
        revision, updatedAt: now });
      return { target: { kind: "external_link", id: link._id }, targetPublicId, revision, beforeRevision: link.revision };
    });
  },
});
