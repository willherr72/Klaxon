import { defineTable } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { isPlanningTag } from "./taskTimeline";
import { workspaceMutableFields } from "./values";

/**
 * The workspace's tag list: the names a task can be tagged with ("code", "hw") and the color each one shows in.
 *
 * Tasks keep their tags as names, so agents, imports and backups read and write plain words. The list gives those
 * words one spelling and a color. A name a task gains that the list lacks joins the list, so a tag Dot or the planner
 * adds is never orphaned; a name matches the list without regard to case, and the task takes the list's spelling.
 */
export const tagColors = ["slate", "red", "orange", "amber", "green", "teal", "blue", "violet", "pink"] as const;
export type TagColor = typeof tagColors[number];
export const tagColor = v.union(...tagColors.map(color => v.literal(color)));
/** Colors given to new tags in turn. Slate stays for tags the owner wants quiet. */
const autoColors = tagColors.filter(color => color !== "slate");

export const tagListLimit = 100;
export const tagNameLimit = 128;

export const taskTagTables = {
  taskTags: defineTable({
    ...workspaceMutableFields,
    name: v.string(),
    /** The name in lower case, for matching without regard to case. */
    key: v.string(),
    color: tagColor,
    rank: v.number(),
  })
    .index("by_workspace_key", ["workspaceId", "key"])
    .index("by_workspace_rank", ["workspaceId", "rank"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),
};

type Tag = Doc<"taskTags">;
type WorkspaceId = Id<"workspaces">;

function invalid(field: string): never {
  throw new ConvexError({ code: "INVALID_ARGUMENT", field });
}

/** One line, single spaces, at most 128 characters. */
export function tagName(name: string) {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > tagNameLimit) invalid("name");
  return clean;
}

export const tagKey = (name: string) => name.toLocaleLowerCase("en-US");

export async function tagList(db: DatabaseReader, workspaceId: WorkspaceId) {
  // At most one old list's worth of planning tokens can predate the dedicated fields.
  const rows = await db.query("taskTags").withIndex("by_workspace_rank", q => q.eq("workspaceId", workspaceId)).take(2 * tagListLimit + 1);
  return rows.filter(tag => !isPlanningTag(tag.name));
}

export function publicTag({ publicId, name, color, rank, revision }: Pick<Tag, "publicId" | "name" | "color" | "rank" | "revision">) {
  return { publicId, name, color, rank, revision };
}

export async function tagByKey(db: DatabaseReader, workspaceId: WorkspaceId, key: string) {
  return db.query("taskTags").withIndex("by_workspace_key", q => q.eq("workspaceId", workspaceId).eq("key", key)).first();
}

export async function addTag(db: DatabaseWriter, workspaceId: WorkspaceId, name: string, now: number, color?: TagColor) {
  if (isPlanningTag(name)) invalid("name");
  const tags = await tagList(db, workspaceId);
  if (tags.length >= tagListLimit) throw new ConvexError({ code: "TAG_LIMIT", limit: tagListLimit });
  const rank = tags.length ? tags[tags.length - 1].rank + 1 : 0;
  const row = { workspaceId, publicId: crypto.randomUUID(), name, key: tagKey(name), color: color ?? autoColors[tags.length % autoColors.length],
    rank, createdAt: now, updatedAt: now, revision: 1 };
  const id = await db.insert("taskTags", row);
  return { _id: id, ...row };
}

/**
 * A task's tags as the list spells them, each once, in the order given. Names the list lacks are added to it.
 */
export async function adoptTags(db: DatabaseWriter, workspaceId: WorkspaceId, names: string[], now: number) {
  const adopted: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = tagName(raw);
    const key = tagKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isPlanningTag(name)) { adopted.push(name); continue; }
    const listed = await tagByKey(db, workspaceId, key) ?? await addTag(db, workspaceId, name, now);
    adopted.push(listed.name);
  }
  return adopted;
}

export async function tagByPublicId(db: DatabaseReader, workspaceId: WorkspaceId, publicId: string) {
  return db.query("taskTags").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
}

/**
 * Bring one page of the workspace's tasks in line after a tag was renamed or deleted: the old name becomes the tag's
 * current name, or goes when the tag is gone. Reading the name per page lets a second rename during the walk win.
 * Returns the cursor to continue from, or null when done. Each changed task gets a new revision, so an editor holding
 * the old tags sees the change instead of writing them back.
 */
export async function retagPage(db: DatabaseWriter, workspaceId: WorkspaceId, fromKey: string, tagPublicId: string,
  cursor: string | null, now: number, numItems = 100) {
  const to = (await tagByPublicId(db, workspaceId, tagPublicId))?.name ?? null;
  const page = await db.query("tasks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))
    .paginate({ cursor, numItems });
  for (const task of page.page) {
    if (!task.tags?.some(tag => tagKey(tag) === fromKey)) continue;
    const next: string[] = [];
    for (const tag of task.tags) {
      const value = tagKey(tag) === fromKey ? to : tag;
      if (value !== null && !next.some(kept => tagKey(kept) === tagKey(value))) next.push(value);
    }
    await db.patch("tasks", task._id, { tags: next.length ? next : undefined, updatedAt: now, revision: task.revision + 1 });
  }
  return page.isDone ? null : page.continueCursor;
}
