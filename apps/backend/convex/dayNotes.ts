import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { checkNoteLength, noteForDate } from "./model/dayNoteStore";
import { requireExpectedRevision, runOperation, sha256 } from "./model/operations";

const dateArgs = { workspaceId: v.id("workspaces"), localDate: v.string() };

export const get = query({
  args: dateArgs,
  handler: async (ctx, { workspaceId, localDate }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const note = await noteForDate(ctx.db, workspaceId, localDate);
    return { note: note ? { publicId: note.publicId, revision: note.revision, localDate, body: note.body } : null };
  },
});

export const save = mutation({
  args: { ...dateArgs, operationId: v.string(), expectedRevision: v.number(), body: v.string() },
  handler: async (ctx, { workspaceId, localDate, operationId, expectedRevision, body }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { workspace } = await authorize(ctx.db, workspaceId, userId, "write");
    checkNoteLength(body);
    // A full-length Unicode note can exceed the receipt helper's bounded input size.
    const bodyDigest = await sha256(new TextEncoder().encode(JSON.stringify(body)));
    return runOperation(ctx.db, {
      workspace, actor: { kind: "user", userId }, origin: "app", action: "dayNote.save", operationId,
      expectedRevision: expectedRevision === 0 ? undefined : expectedRevision, input: { localDate, bodyDigest },
    }, async ({ db, now }) => {
      const note = await noteForDate(db, workspaceId, localDate);
      requireExpectedRevision(expectedRevision, note?.revision ?? 0);
      if (expectedRevision === Number.MAX_SAFE_INTEGER) throw new ConvexError({ code: "INVALID_STATE" });
      const revision = expectedRevision + 1;
      const version = { body, updatedAt: now, revision };
      if (note) {
        await db.patch(note._id, version);
        return { target: { kind: "day_note", id: note._id }, targetPublicId: note.publicId,
          beforeRevision: note.revision, revision };
      }
      const publicId = crypto.randomUUID();
      const id = await db.insert("dayNotes", { workspaceId, localDate, publicId, createdAt: now,
        source: { kind: "manual" }, ...version });
      return { target: { kind: "day_note", id }, targetPublicId: publicId, revision };
    });
  },
});
