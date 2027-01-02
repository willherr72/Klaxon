import { getAuthUserId } from "@convex-dev/auth/server";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { automaticImportsDeferred } from "./model/integrationCadenceJobs";
import { t3ThreadUrl } from "./model/t3Thread";
import { t3Observation } from "./model/integrations";
import { clearObservation, observationFor, workStatus } from "./model/workStatus";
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
      const identity = { publicId, revision, relationship, provider, editable: editable(link) && (!link.t3Tracking || role === "owner") };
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
        ...(role === "owner" && provider === "t3" && editable(link) ? {
          canTrack: task.status !== "done" && task.status !== "archived",
          ...(link.t3Tracking?.ownerId === userId && { work: await workStatus(ctx.db, link._id),
            ...(link.t3Tracking.assignment && { automatic: true }) }),
        } : {}),
        ...(selected ? {githubRefresh: await refreshStatus(ctx.db, link, selected.connection, selected.repository, Date.now())} : {}),
        ...(pr ? {pullRequest: pr} : {}) };
    })) };
  },
});

export const apply = mutation({
  args: { ...scope, operationId: v.string(), command: v.union(
    v.object({ kind: v.literal("link.add"), publicId: v.string(), ...reference }),
    v.object({ kind: v.literal("link.edit"), publicId: v.string(), expectedRevision: v.number(), ...reference }),
    v.object({ kind: v.literal("link.tracking"), publicId: v.string(), expectedRevision: v.number(), enabled: v.boolean() }),
    v.object({ kind: v.literal("link.remove"), publicId: v.string(), expectedRevision: v.number() }),
  ) },
  handler: async (ctx, { workspaceId, taskId, operationId, command }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, command.kind === "link.tracking" ? "manage" : "write");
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
      if (link.t3Tracking && userId !== workspace.ownerId) throw new ConvexError({ code: "FORBIDDEN" });
      checkRevision(link.revision, command.expectedRevision);
      const revision = link.revision + 1;
      if (command.kind === "link.tracking") {
        if (link.provider !== "t3" || !t3ThreadUrl(link.canonicalUrl ?? "") || (command.enabled && task.status === "done")) {
          throw new ConvexError({ code: "INVALID_STATE" });
        }
        if (command.enabled && await db.query("externalLinks").withIndex("by_workspace_tracker_task", q =>
          q.eq("workspaceId", workspaceId).eq("taskId", taskId).eq("t3Tracking.ownerId", userId)).first()) {
          throw new ConvexError({ code: "ALREADY_EXISTS" });
        }
        if (command.enabled && await db.query("externalLinks").withIndex("by_target_dispatch", q =>
          q.eq("canonicalUrl", link.canonicalUrl).eq("t3Tracking.assignment.finished", false)).first()) {
          throw new ConvexError({ code: "THREAD_ASSIGNED" });
        }
        if (!command.enabled) await clearObservation(db, link._id);
        await db.patch("externalLinks", link._id, {
          t3Tracking: command.enabled ? { ownerId: userId } : undefined, revision, updatedAt: now,
        });
        return { target: { kind: "external_link", id: link._id }, targetPublicId, revision, beforeRevision: link.revision };
      }
      const fields = command.kind === "link.remove" ? { removedAt: now, githubPrKey: undefined } : referenceFields(command, true);
      const changedTarget = command.kind === "link.remove" || fields.githubPrKey !== link.githubPrKey;
      const clearTracking = !("canonicalUrl" in fields) || fields.canonicalUrl !== link.canonicalUrl;
      if (clearTracking && link.t3Tracking) await clearObservation(db, link._id);
      await db.patch("externalLinks", link._id, { ...fields,
        ...(clearTracking && { t3Tracking: undefined }),
        ...(changedTarget && { githubPullRequest: undefined, githubRefreshJob: undefined }),
        revision, updatedAt: now });
      return { target: { kind: "external_link", id: link._id }, targetPublicId, revision, beforeRevision: link.revision };
    });
  },
});

// Only the owner's signed-in desktop needs the thread identifiers. A passive
// link (including one pasted into a description) never starts a local read.
export const tracked = query({
  args: { workspaceId: v.id("workspaces"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { workspaceId, paginationOpts }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    if (automaticImportsDeferred()) return { page: [], isDone: true, continueCursor: "" };
    // Undefined (manual) sorts before false (in flight). Completed automatic
    // assignments stay visible to Dot without adding pages to desktop polling.
    const result = await ctx.db.query("externalLinks").withIndex("by_workspace_dispatch", q =>
      q.eq("workspaceId", workspaceId).eq("t3Tracking.ownerId", userId).eq("t3Tracking.paused", undefined)
        .lt("t3Tracking.assignment.finished", true))
      .paginate(boundedPage(paginationOpts));
    const rows = await Promise.all(result.page.map(async link => {
      const assignment = link.t3Tracking?.assignment;
      if (assignment && (assignment.finished || !assignment.runKey)) return [];
      const canonicalUrl = t3ThreadUrl(link.canonicalUrl ?? "");
      if (!canonicalUrl || link.provider !== "t3" || !editable(link) || link.removedAt !== undefined) return [];
      const task = await ctx.db.get("tasks", link.taskId);
      if (!task || task.workspaceId !== workspaceId || task.status === "done" || task.status === "archived") return [];
      return [{ publicId: link.publicId, revision: link.revision, canonicalUrl,
        ...(assignment && { runKey: assignment.runKey, captainQuestions: assignment.captainQuestions }) }];
    }));
    return { ...result, page: rows.flat() };
  },
});

// Shared by the desktop tracker and Dot. Subscribe to just the status of one
// assignment so its siblings and the task queue stay cached when it changes.
export const work = query({
  args: { workspaceId: v.id("workspaces"), publicId: v.string(), revision: v.number() },
  handler: async (ctx, { workspaceId, publicId, revision }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    const link = await linkByPublicId(ctx.db, workspaceId, publicId);
    if (!link || link.revision !== revision || link.removedAt !== undefined ||
        link.t3Tracking?.ownerId !== userId || link.t3Tracking.paused) return null;
    return workStatus(ctx.db, link._id, true);
  },
});

function validLine(text: string, max: number) {
  return !!text && text.trim() === text && text.length <= max && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

// Like GitHub's cached details, observations never edit a task or advance its
// revision. The link revision guards handback and re-linking. The previous
// attempt guards two desktops returning the same poll out of order.
export const observe = mutation({
  args: { workspaceId: v.id("workspaces"), publicId: v.string(), expectedRevision: v.number(),
    previousAttempt: v.union(v.null(), v.number()), observation: v.union(v.null(), t3Observation),
    newRun: v.optional(v.literal(true)), runKey: v.optional(v.string()) },
  handler: async (ctx, { workspaceId, publicId, expectedRevision, previousAttempt, observation, newRun, runKey }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "manage");
    const link = await linkByPublicId(ctx.db, workspaceId, publicId);
    if (!link || link.removedAt !== undefined) throw new ConvexError({ code: "NOT_FOUND" });
    checkRevision(link.revision, expectedRevision);
    const task = await requireTask(ctx.db, workspaceId, link.taskId);
    const current = link.t3Tracking;
    if (current?.ownerId !== userId || current.paused || link.provider !== "t3" || !editable(link)
      || task.status === "done" || task.status === "archived") throw new ConvexError({ code: "INVALID_STATE" });
    const assignment = current.assignment;
    if (assignment ? assignment.finished || !runKey || runKey !== assignment.runKey || newRun : runKey !== undefined) {
      throw new ConvexError({ code: "INVALID_STATE" });
    }
    const snapshot = await observationFor(ctx.db, link._id);
    const last = snapshot?.last;
    if ((snapshot?.unavailableAt ?? last?.checkedAt ?? null) !== previousAttempt) return;
    const now = Math.max(Date.now(), (previousAttempt ?? 0) + 1);
    if (observation) {
      const question = observation.question;
      if (question && (!assignment?.captainQuestions || observation.state !== "needs_input" ||
          !/^[a-f0-9]{64}$/.test(question.id) || !validLine(question.text, 500) ||
          question.choices.length < 2 || question.choices.length > 6 ||
          !question.choices.every(choice => validLine(choice, 120)) ||
          new Set(question.choices).size !== question.choices.length ||
          (last?.question?.id === question.id && (last.question.text !== question.text ||
            JSON.stringify(last.question.choices) !== JSON.stringify(question.choices))))) {
        throw new ConvexError({ code: "INVALID_ARGUMENT" });
      }
      const at = observation.sourceUpdatedAt;
      if (!Number.isSafeInteger(at) || at < 0 || at > now + 300_000) throw new ConvexError({ code: "INVALID_ARGUMENT" });
      if (last && at < last.sourceUpdatedAt) return;
      if (last?.state === observation.state && last.question?.id === question?.id && snapshot?.unavailableAt === undefined) {
        if (!newRun || observation.state !== "completed" || at <= last.sourceUpdatedAt) return;
      }
    } else if (snapshot?.unavailableAt !== undefined) return;
    const reply = !observation || observation.question?.id === last?.question?.id ? snapshot?.reply : undefined;
    const value = observation
      ? { linkId: link._id, last: { ...observation, checkedAt: now }, reply }
      : { linkId: link._id, last, unavailableAt: now, reply };
    if (snapshot) await ctx.db.replace("t3Observations", snapshot._id, value);
    else await ctx.db.insert("t3Observations", value);
    if (assignment && observation?.state === "completed") {
      await ctx.db.patch("externalLinks", link._id, {
        t3Tracking: { ...current, assignment: { finished: true } }, revision: link.revision + 1, updatedAt: now,
      });
    }
  },
});
