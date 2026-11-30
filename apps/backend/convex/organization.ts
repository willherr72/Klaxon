import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { authorize, requireSessionUser } from "./model/access";
import { canReadLinearMirror } from "./model/connectionPolicy";
import { dayNoteSearchExcerpt } from "./model/dayNoteSearchExcerpt";
import { checkPublicId, requiredText } from "./model/taskDomain";
import { runOperation } from "./model/operations";

const scope = { workspaceId: v.id("workspaces") };
const projectScope = { ...scope, projectId: v.id("projects") };

async function projectRecord(db: DatabaseReader, workspaceId: Id<"workspaces">, projectId: Id<"projects">) {
  const project = await db.get("projects", projectId);
  if (!project || project.workspaceId !== workspaceId) throw new ConvexError({ code: "NOT_FOUND" });
  return project;
}

export const lanes = query({
  args: projectScope,
  handler: async (ctx, {workspaceId, projectId}) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const project = await projectRecord(ctx.db, workspaceId, projectId);
    const limit = 64;
    const groups = await Promise.all([projectId, undefined].map(id => ctx.db.query("lanes")
      .withIndex("by_workspace_project_active_rank", q => q.eq("workspaceId", workspaceId)
        .eq("projectId", id).eq("archivedAt", undefined)).take(limit + 1)));
    const configured = new Map(project.board?.laneIds.map((id,i) => [id,i]));
    const rows = groups.flat().sort((a,b) => (configured.get(a._id) ?? Infinity) - (configured.get(b._id) ?? Infinity)
      || a.rank - b.rank || a.publicId.localeCompare(b.publicId));
    return { lanes: rows.slice(0,limit).map(({_id,publicId,name,rank}) => ({_id,publicId,name,rank})), partial: rows.length > limit };
  },
});

export const createLane = mutation({
  args: {...projectScope, operationId: v.string(), publicId: v.string(), name: v.string()},
  handler: async (ctx, {workspaceId, projectId, operationId, publicId, name}) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const {workspace} = await authorize(ctx.db, workspaceId, userId, "write");
    const project = await projectRecord(ctx.db, workspaceId, projectId);
    checkPublicId(publicId);
    return runOperation(ctx.db, {workspace, actor:{kind:"user",userId}, origin:"app", action:"lane.create",
      operationId, targetPublicId: publicId, input:{projectId,publicId,name}}, async ({db,now}) => {
      if (project.archivedAt !== undefined) throw new ConvexError({code:"INVALID_STATE"});
      const existing = await db.query("lanes").withIndex("by_workspace_public_id", q =>
        q.eq("workspaceId",workspaceId).eq("publicId",publicId)).unique();
      if (existing) throw new ConvexError({code:"ALREADY_EXISTS"});
      const last = await db.query("lanes").withIndex("by_workspace_project_rank", q =>
        q.eq("workspaceId",workspaceId).eq("projectId",projectId)).order("desc").first();
      const rank = last ? last.rank + 1 : 0;
      if (!Number.isFinite(rank) || (last && rank <= last.rank)) throw new ConvexError({code:"RANK_LIMIT"});
      const id = await db.insert("lanes",{workspaceId,projectId,publicId,name:requiredText(name,"name",512),rank,
        isDefault:false,createdAt:now,updatedAt:now,revision:1});
      return {target:{kind:"lane",id},targetPublicId: publicId,revision:1};
    });
  },
});

async function exactLinkedTasks(db: DatabaseReader, workspaceId: Id<"workspaces">, userId: Id<"users">,
  owner: boolean, term: string, window: number) {
  const linearKeys = (connectionId?: Id<"integrationConnections">) =>
    db.query("externalLinks").withIndex("by_workspace_provider_relationship_label_removed", q => {
      const range = q.eq("workspaceId", workspaceId).eq("provider", "linear").eq("relationship", "managed_mirror")
        .eq("label", term).eq("removedAt", undefined);
      return connectionId ? range.eq("connectionId", connectionId) : range;
    }).take(window);
  const byId = (relationship: "reference" | "managed_mirror") =>
    db.query("externalLinks").withIndex("by_workspace_external_id_removed", q => q.eq("workspaceId", workspaceId)
      .eq("externalObjectId", term).eq("removedAt", undefined).eq("relationship", relationship)).take(window);
  const [references, mirrors, keys] = await Promise.all([byId("reference"), byId("managed_mirror"), owner ? linearKeys() : []]);
  const taskIds = new Set(references.map(link => link.taskId));
  const candidates = [...mirrors, ...keys];
  const readableSources = new Map<Id<"integrationConnections">, boolean>();

  if (mirrors.length === window) {
    // Non-Linear mirrors are workspace-readable. A history of Linear reconnects can fill the first ID window.
    const otherProviders = await Promise.all((["lt", "gt"] as const).map(bound =>
      db.query("externalLinks").withIndex("by_workspace_external_id_removed", q =>
        q.eq("workspaceId", workspaceId).eq("externalObjectId", term).eq("removedAt", undefined)
          .eq("relationship", "managed_mirror")[bound]("provider", "linear")).take(window)));
    candidates.push(...otherProviders.flat());
  }
  if (owner && (mirrors.length === window || keys.length === window)) {
    // Search current sources directly when older mirrors could have displaced a readable match.
    const states = ["active", "paused", "reauthorization_required"] as const;
    const sources = await Promise.all(states.map(state => db.query("integrationConnections")
      .withIndex("by_workspace_user_provider_state", q => q.eq("workspaceId", workspaceId).eq("userId", userId)
        .eq("provider", "linear").eq("state", state)).order("desc").take(window)));
    const recovered = await Promise.all(sources.flat().map(async source => {
      const readable = await canReadLinearMirror(db, source, workspaceId, userId);
      readableSources.set(source._id, readable);
      if (!readable) return [];
      const [id, labels] = await Promise.all([
        mirrors.length === window ? db.query("externalLinks").withIndex("by_workspace_connection_external_id", q =>
          q.eq("workspaceId", workspaceId).eq("connectionId", source._id).eq("externalObjectId", term)
            .eq("relationship", "managed_mirror")).first() : null,
        keys.length === window ? linearKeys(source._id) : [],
      ]);
      return id && id.removedAt === undefined ? [id, ...labels] : labels;
    }));
    candidates.push(...recovered.flat());
  }
  for (const link of candidates) {
    if (link.provider === "linear") {
      const { connectionId } = link;
      if (!owner || !connectionId) continue;
      if (!readableSources.has(connectionId)) {
        const source = await db.get("integrationConnections", connectionId);
        readableSources.set(connectionId, await canReadLinearMirror(db, source, workspaceId, userId));
      }
      if (!readableSources.get(connectionId)) continue;
    }
    taskIds.add(link.taskId);
  }
  const ids = [...taskIds];
  const tasks = new Map<string, Doc<"tasks">>();
  for (let start = 0; start < ids.length && tasks.size < window;) {
    const batch = ids.slice(start, start + window - tasks.size);
    const rows = await Promise.all(batch.map(id => db.get("tasks", id)));
    for (const task of rows) {
      if (task?.workspaceId === workspaceId) tasks.set(task.publicId, task);
    }
    start += batch.length;
  }
  return [...tasks.values()];
}

export const search = query({
  args: { ...scope, text: v.string() },
  handler: async (ctx, { workspaceId, text }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { role } = await authorize(ctx.db, workspaceId, userId, "read");
    const term = requiredText(text, "text", 256);
    const limit = 12;
    const [titles, descriptions, linkedTasks, notes] = await Promise.all([
      ctx.db.query("tasks").withSearchIndex("search_title", q => q.search("title", term).eq("workspaceId", workspaceId)).take(limit + 1),
      ctx.db.query("tasks").withSearchIndex("search_description", q => q.search("description", term).eq("workspaceId", workspaceId)).take(limit + 1),
      exactLinkedTasks(ctx.db, workspaceId, userId, role === "owner", term, limit + 1),
      ctx.db.query("dayNotes").withSearchIndex("search_body", q => q.search("body", term).eq("workspaceId", workspaceId)).take(limit + 1),
    ]);
    // Keep exact references first, then alternate ranked title and description-only hits.
    const taskIds = new Set(linkedTasks.map(task => task._id));
    const titleMatches = titles.filter(task => !taskIds.has(task._id));
    const seenIds = new Set([...taskIds, ...titleMatches.map(task => task._id)]);
    const descriptionOnly = descriptions.filter(task => !seenIds.has(task._id));
    const rankedTasks = [...linkedTasks];
    for (let i = 0; i < Math.max(titleMatches.length, descriptionOnly.length); i++) {
      if (titleMatches[i]) rankedTasks.push(titleMatches[i]);
      if (descriptionOnly[i]) rankedTasks.push(descriptionOnly[i]);
    }
    const matches = new Map(rankedTasks.flatMap(task => task?.workspaceId === workspaceId
      ? [[task.publicId, { publicId: task.publicId, title: task.title, status: task.status }] as const] : []));
    return { tasks: [...matches.values()].slice(0,limit), notes: notes.slice(0,limit).map(note => ({
      publicId: note.publicId, localDate: note.localDate, excerpt: dayNoteSearchExcerpt(note.body, term),
    })), partial: matches.size > limit || notes.length > limit };
  },
});
