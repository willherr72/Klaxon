import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import { getAgentNoteArgs, listAgentNoteArgs, searchAgentNoteArgs, writeAgentNoteSectionArgs } from "./model/agentNotes";
import { readAgentPage } from "./model/agentPagination";
import { checkedReason, portableReceipt } from "./model/agentTasks";
import { addLocalDays } from "./model/calendarTime";
import { dayNoteSearchExcerpt } from "./model/dayNoteSearchExcerpt";
import { noteForDate, writeNoteSection } from "./model/dayNoteStore";
import { requireExpectedRevision, runOperation, sha256 } from "./model/operations";
import { requiredText } from "./model/taskDomain";

const authArgs = { ...agentAuthArgs, workspacePublicId: v.string() };
const maxBodyPreview = 2000;

function summary({ publicId, localDate, revision, updatedAt }: Doc<"dayNotes">) {
  return { publicId, localDate, revision, updatedAt };
}

function checkedDate(localDate: string | undefined, field: string) {
  if (localDate === undefined) return undefined;
  try {
    if (addLocalDays(localDate, 0) === localDate) return localDate;
  } catch {
    // Reported below with the argument's name.
  }
  throw new ConvexError({ code: "INVALID_ARGUMENT", field });
}

export const list = internalQuery({
  args: { ...authArgs, ...listAgentNoteArgs.fields },
  handler: async ({ db }, { from, to, cursor, limit, ...auth }) => {
    const { workspaceId } = await authorizeAgent(db, auth, "captures:read");
    const first = checkedDate(from, "from");
    const last = checkedDate(to, "to");
    if (first && last && first > last) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "to" });
    const notes = db.query("dayNotes").withIndex("by_workspace_local_date", q => {
      const scoped = q.eq("workspaceId", workspaceId);
      const lower = first ? scoped.gte("localDate", first) : scoped;
      return last ? lower.lte("localDate", last) : lower;
    }).order("desc");
    const result = await readAgentPage(options => notes.paginate(options), { cursor, limit });
    return { items: result.page.map(note => ({ ...summary(note), body: note.body.slice(0, maxBodyPreview),
      bodyTruncated: note.body.length > maxBodyPreview ? true : undefined })),
    nextCursor: result.isDone ? null : result.continueCursor };
  },
});

export const search = internalQuery({
  args: { ...authArgs, ...searchAgentNoteArgs.fields },
  handler: async ({ db }, { text, cursor, limit, ...auth }) => {
    const { workspaceId } = await authorizeAgent(db, auth, "captures:read");
    const term = requiredText(text, "text", 256);
    const hits = db.query("dayNotes").withSearchIndex("search_body", q => q.search("body", term).eq("workspaceId", workspaceId));
    const result = await readAgentPage(options => hits.paginate(options), { cursor, limit });
    return { items: result.page.map(note => ({ ...summary(note), excerpt: dayNoteSearchExcerpt(note.body, term) })),
      nextCursor: result.isDone ? null : result.continueCursor };
  },
});

export const get = internalQuery({
  args: { ...authArgs, ...getAgentNoteArgs.fields },
  handler: async ({ db }, { localDate, ...auth }) => {
    const { workspaceId } = await authorizeAgent(db, auth, "captures:read");
    const note = await noteForDate(db, workspaceId, checkedDate(localDate, "localDate")!);
    return { note: note ? { ...summary(note), body: note.body } : null };
  },
});

/** Replaces or adds one headed section of a day note, keeping every other line, at the note's exact revision. */
export const writeSection = internalMutation({
  args: { ...authArgs, ...writeAgentNoteSectionArgs.fields, origin: v.optional(v.union(v.literal("api"), v.literal("mcp"))) },
  handler: async ({ db }, { origin = "api", localDate, expectedRevision, operationId, reason, heading, body, ...auth }) => {
    const { workspace, actor } = await authorizeAgent(db, auth, "captures:write");
    const agentReason = checkedReason(reason);
    checkedDate(localDate, "localDate");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision === Number.MAX_SAFE_INTEGER) {
      throw new ConvexError({ code: "INVALID_ARGUMENT", field: "expectedRevision" });
    }
    // A long section can exceed the receipt helper's bounded input size.
    const bodyDigest = await sha256(new TextEncoder().encode(JSON.stringify(body)));
    const result = await runOperation(db, {
      workspace, actor, origin, action: "dayNote.writeSection", operationId,
      expectedRevision: expectedRevision === 0 ? undefined : expectedRevision,
      input: { localDate, heading, bodyDigest, reason: agentReason },
    }, async ({ now }) => {
      const note = await noteForDate(db, workspace._id, localDate);
      requireExpectedRevision(expectedRevision, note?.revision ?? 0);
      const written = writeNoteSection(note?.body ?? "", heading, body);
      const revision = expectedRevision + 1;
      if (note) {
        await db.patch(note._id, { body: written.body, updatedAt: now, revision });
        return { target: { kind: "day_note", id: note._id }, targetPublicId: note.publicId,
          beforeRevision: note.revision, revision, agentReason };
      }
      const publicId = crypto.randomUUID();
      const id = await db.insert("dayNotes", { workspaceId: workspace._id, localDate, publicId, createdAt: now,
        source: { kind: "agent", credentialId: actor.credentialId }, body: written.body, updatedAt: now, revision });
      return { target: { kind: "day_note", id }, targetPublicId: publicId, revision, agentReason };
    });
    return portableReceipt(db, result);
  },
});
