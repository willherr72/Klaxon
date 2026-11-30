import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { requiredText } from "./taskDomain";
import { githubPrKey } from "./githubPullRequest";
import { isT3ThreadCandidate, t3ThreadUrl } from "./t3Thread";
import { parseObsidianNote } from "./obsidianNoteUri";
import { hasReferenceCredential } from "./referenceUrl";

export function linkByPublicId(db: DatabaseReader, workspaceId: Id<"workspaces">, publicId: string) {
  return db.query("externalLinks").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
}

export function referenceFields(input: { url: string; label?: string }, allowAppLinks = false) {
  const raw = requiredText(input.url, "url", 4096);
  const label = input.label?.trim() ? requiredText(input.label, "label", 512) : undefined;
  if (allowAppLinks && parseObsidianNote(raw)) {
    return { provider: "obsidian" as const, canonicalUrl: raw, label, githubPrKey: undefined };
  }
  if (allowAppLinks && isT3ThreadCandidate(raw)) {
    const canonicalUrl = t3ThreadUrl(raw);
    if (!canonicalUrl) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "url" });
    return { provider: "t3" as const, canonicalUrl, label, githubPrKey: undefined };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConvexError({ code: "INVALID_ARGUMENT", field: "url" });
  }
  if (url.protocol !== "https:" || url.username || url.password || /[\x00-\x20\x7f]/u.test(raw) || hasReferenceCredential(url)) {
    throw new ConvexError({ code: "INVALID_ARGUMENT", field: "url" });
  }
  return { provider: "url" as const, canonicalUrl: url.href, label, githubPrKey: githubPrKey(url) };
}

export async function addReference(db: DatabaseWriter, task: Doc<"tasks">,
  input: { publicId: string; url: string; label?: string }, now: number, allowAppLinks = false) {
  if (task.status === "archived") throw new ConvexError({ code: "INVALID_STATE" });
  const { workspaceId, _id: taskId } = task;
  const { publicId } = input;
  if (await linkByPublicId(db, workspaceId, publicId)) throw new ConvexError({ code: "ALREADY_EXISTS" });
  const id = await db.insert("externalLinks", {
    workspaceId, taskId, publicId, relationship: "reference",
    ...referenceFields(input, allowAppLinks), createdAt: now, updatedAt: now, revision: 1,
  });
  return { target: { kind: "external_link" as const, id }, targetPublicId: publicId, revision: 1 };
}
