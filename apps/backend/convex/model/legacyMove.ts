import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { runOperation } from "./operations";
import { hasCurrentOccurrence, storedOccurrence } from "./reminderStore";
import { closeReminderOccurrence, materializeReminder } from "./reminderWrites";

/**
 * Moving a finished Klaxon 1 import into the owner's planner.
 *
 * The import writes into its own workspace so it can be checked first. This moves its lanes,
 * tasks, steps, captures, reminders and day notes into the owner's startup workspace, one bounded
 * batch per call, then deletes the import workspace. Rows keep their document IDs, so references
 * between moved rows stay valid. A row whose public ID the planner already has (the same Klaxon 1
 * item moved before) is skipped, and references to it point at the planner's copy. A day note for
 * a date the planner already has a note for is appended to that note.
 */

type Workspace = Doc<"workspaces">;
type Job = NonNullable<Workspace["legacyMove"]>;
type Writer = MutationCtx["db"];

const batch = 64;
const movedTables = ["lanes", "tasks", "taskSteps", "captures", "reminders", "dayNotes"] as const;
type Moved = typeof movedTables[number];
/** Anything here was added to the import workspace after the import, and the move does not carry it. */
const unsupportedTables = ["projects", "dayPlans", "timeBlocks", "externalLinks", "integrationConnections",
  "pushSubscriptions", "calendarEvents", "planRevisions", "syncCheckpoints"] as const;
/** Bookkeeping the import workspace may hold, deleted before the workspace itself. */
const cleanupTables = ["lanes", "tasks", "taskSteps", "captures", "reminders", "dayNotes", "deliveryAttempts",
  "reminderOccurrences", "importMappings", "activityEvents", "operationReceipts", "preferences", "retiredStepIds",
  "memberships"] as const;

export const moveAction = "legacy_import.move_into_planner";

function moveError(code: string): never {
  throw new ConvexError(code);
}

async function startupWorkspace(db: Writer, userId: Id<"users">, source: Workspace) {
  const user = await db.get("users", userId);
  for (const id of [user?.startupPreference?.workspaceId, user?.personalWorkspaceId]) {
    if (!id || id === source._id) continue;
    const workspace = await db.get("workspaces", id);
    if (!workspace || workspace.legacyImport || workspace.ownerId !== userId) continue;
    const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", id).eq("userId", userId)).unique();
    if (membership?.role === "owner") return workspace;
  }
  moveError("LEGACY_MOVE_NO_PLANNER");
}

async function begin(db: Writer, source: Workspace, userId: Id<"users">, now: number): Promise<Job> {
  const run = await db.query("importRuns").withIndex("by_workspace_created_at", q => q.eq("workspaceId", source._id))
    .order("desc").first();
  if (!run || run.format !== "legacy_sqlite" || (run.state !== "verified" && run.state !== "needs_reconciliation")) {
    moveError("LEGACY_MOVE_UNFINISHED");
  }
  const members = await db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", source._id)).take(2);
  if (members.length !== 1 || members[0].userId !== userId) moveError("LEGACY_MOVE_SHARED");
  for (const table of unsupportedTables) {
    const row = await db.query(table).withIndex("by_workspace_public_id", q => q.eq("workspaceId", source._id)).first();
    if (row) moveError("LEGACY_MOVE_UNSUPPORTED");
  }
  const destination = await startupWorkspace(db, userId, source);
  return { destinationId: destination._id, phase: 0, cursor: null, moved: 0, skipped: 0, startedAt: now };
}

/** The destination's row with the same public ID, if the planner already has one. */
async function existing<T extends Moved>(db: Writer, table: T, destinationId: Id<"workspaces">, publicId: string) {
  return db.query(table as Moved).withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", destinationId).eq("publicId", publicId)).unique() as Promise<Doc<T> | null>;
}

/** Where a reference into the import workspace points once the move is done. */
async function resolve<T extends "lanes" | "tasks" | "captures">(db: Writer, table: T, id: Id<T>,
  sourceId: Id<"workspaces">, destinationId: Id<"workspaces">): Promise<Id<T> | undefined> {
  const row = await db.get(table, id) as Doc<T> | null;
  if (!row) return undefined;
  if (row.workspaceId === destinationId) return id;
  if (row.workspaceId !== sourceId) return undefined;
  // A row the planner already has is skipped and later deleted; point at the planner's copy.
  const kept = await existing(db, table, destinationId, row.publicId);
  return kept ? kept._id as Id<T> : id;
}

async function moveRow(ctx: MutationCtx, table: Moved, row: Doc<Moved>, job: Job, sourceId: Id<"workspaces">, now: number) {
  const { db } = ctx;
  const to = job.destinationId;
  const kept = await existing(db, table, to, row.publicId);
  if (table === "dayNotes") {
    const note = row as Doc<"dayNotes">;
    const sameDate = kept ? null : await db.query("dayNotes").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", to).eq("localDate", note.localDate)).first();
    if (sameDate) {
      if (sameDate.body.trim() !== note.body.trim() && !sameDate.body.includes(note.body.trim())) {
        await db.patch("dayNotes", sameDate._id, { body: sameDate.body.trimEnd() + "\n\n" + note.body.trim(),
          revision: sameDate.revision + 1, updatedAt: now });
      }
      return "skipped";
    }
  }
  if (kept) return "skipped";
  const patch: Record<string, unknown> = { workspaceId: to };
  if (table === "lanes" && (row as Doc<"lanes">).isDefault) {
    const planned = await db.query("lanes").withIndex("by_workspace_default", q => q.eq("workspaceId", to).eq("isDefault", true)).first();
    if (planned) patch.isDefault = false;
  }
  if (table === "tasks") {
    const task = row as Doc<"tasks">;
    if (task.laneId) patch.laneId = await resolve(db, "lanes", task.laneId, sourceId, to);
    if (task.source?.kind === "capture") {
      const captureId = await resolve(db, "captures", task.source.captureId, sourceId, to);
      patch.source = captureId ? { kind: "capture", captureId } : { kind: "manual" };
    }
  }
  if (table === "taskSteps") {
    const taskId = await resolve(db, "tasks", (row as Doc<"taskSteps">).taskId, sourceId, to);
    if (!taskId) return "skipped";
    patch.taskId = taskId;
  }
  if (table === "captures") {
    const capture = row as Doc<"captures">;
    if (capture.promotedTaskId) patch.promotedTaskId = await resolve(db, "tasks", capture.promotedTaskId, sourceId, to);
  }
  if (table === "reminders") {
    const reminder = row as Doc<"reminders">;
    if (reminder.taskId) patch.taskId = await resolve(db, "tasks", reminder.taskId, sourceId, to);
    // A reminder turned on in the import workspace stops alerting there and is turned on again in the planner.
    const current = hasCurrentOccurrence(reminder) ? await storedOccurrence(db, reminder) : null;
    const active = current !== null && current.state !== "cancelled";
    if (current && active) await closeReminderOccurrence(ctx, current, "cancelled", now);
    await db.patch("reminders", reminder._id, patch);
    if (active) await materializeReminder(ctx, (await db.get("reminders", reminder._id))!, now);
    return "moved";
  }
  await db.patch(table as Exclude<Moved, "reminders">, row._id as Id<Exclude<Moved, "reminders">>, patch);
  return "moved";
}

async function clearOne(ctx: MutationCtx, table: typeof cleanupTables[number], sourceId: Id<"workspaces">) {
  const { db } = ctx;
  const rows = await (table === "memberships"
    ? db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", sourceId))
    : db.query(table).withIndex("by_workspace_public_id", q => q.eq("workspaceId", sourceId))).take(batch);
  for (const row of rows) {
    if (table === "reminderOccurrences") {
      const jobId = (row as Doc<"reminderOccurrences">).jobId;
      if (jobId) await ctx.scheduler.cancel(jobId);
    }
    await db.delete(table, row._id as Id<typeof table>);
  }
  return rows.length;
}

async function clearByIndex(ctx: MutationCtx, sourceId: Id<"workspaces">) {
  const { db } = ctx;
  const undo = await db.query("taskUndoChanges").withIndex("by_workspace_event", q => q.eq("workspaceId", sourceId)).take(batch);
  for (const row of undo) await db.delete("taskUndoChanges", row._id);
  if (undo.length) return true;
  for (const table of ["nativeReminderGrants", "nativeReminderRoutes"] as const) {
    const rows = await (table === "nativeReminderGrants"
      ? db.query(table).withIndex("by_workspace_user", q => q.eq("workspaceId", sourceId))
      : db.query(table).withIndex("by_workspace_occurrence_device", q => q.eq("workspaceId", sourceId))).take(batch);
    for (const row of rows) await db.delete(table, row._id);
    if (rows.length) return true;
  }
  const runs = await db.query("importRuns").withIndex("by_workspace_created_at", q => q.eq("workspaceId", sourceId)).take(4);
  for (const run of runs) {
    const parts = await db.query("legacyRehearsalParts").withIndex("by_run_batch_part", q => q.eq("runId", run._id)).take(batch);
    for (const part of parts) await db.delete("legacyRehearsalParts", part._id);
    if (parts.length) return true;
    await db.delete("importRuns", run._id);
  }
  return runs.length > 0;
}

/**
 * One step of moving the import workspace `source` into the owner's planner.
 * Returns done with the planner's public ID once the import workspace is deleted.
 */
export async function moveLegacyImportStep(ctx: MutationCtx, source: Workspace, userId: Id<"users">) {
  const { db } = ctx;
  const now = Date.now();
  if (!source.legacyImport || source.ownerId !== userId) moveError("LEGACY_IMPORT_WORKSPACE");
  let job = source.legacyMove ?? await begin(db, source, userId, now);
  const destination = await db.get("workspaces", job.destinationId);
  if (!destination || destination.legacyImport || destination.ownerId !== userId) moveError("LEGACY_MOVE_NO_PLANNER");

  if (job.phase < movedTables.length) {
    const table = movedTables[job.phase];
    const page = await db.query(table).withIndex("by_workspace_public_id", q => q.eq("workspaceId", source._id))
      .paginate({ numItems: batch, cursor: job.cursor });
    let { moved, skipped } = job;
    for (const row of page.page) {
      if (await moveRow(ctx, table, row, job, source._id, now) === "moved") moved++;
      else skipped++;
    }
    job = { ...job, moved, skipped, ...(page.isDone ? { phase: job.phase + 1, cursor: null } : { cursor: page.continueCursor }) };
    await db.patch("workspaces", source._id, { legacyMove: job });
    return { done: false as const, moved, skipped, destinationPublicId: destination.publicId };
  }

  // Delete what stayed behind: skipped duplicates, the import's records and the workspace's own bookkeeping.
  for (const table of cleanupTables) {
    if (table === "memberships") continue;
    if (await clearOne(ctx, table, source._id)) return { done: false as const, moved: job.moved, skipped: job.skipped,
      destinationPublicId: destination.publicId };
  }
  if (await clearByIndex(ctx, source._id)) return { done: false as const, moved: job.moved, skipped: job.skipped,
    destinationPublicId: destination.publicId };
  await clearOne(ctx, "memberships", source._id);
  const user = await db.get("users", userId);
  if (user?.startupPreference?.workspaceId === source._id) {
    await db.patch("users", userId, { startupPreference: { revision: user.startupPreference.revision + 1 } });
  }
  await db.delete("workspaces", source._id);
  await runOperation(db, { workspace: destination, actor: { kind: "user", userId }, origin: "import", action: moveAction,
    // The import workspace's public ID is a UUID and names this move, so a retry finds its receipt.
    operationId: source.publicId, targetPublicId: destination.publicId,
    input: { importWorkspacePublicId: source.publicId, moved: job.moved, skipped: job.skipped } },
  async () => ({ target: { kind: "workspace", id: destination._id }, targetPublicId: destination.publicId, revision: destination.revision }));
  return { done: true as const, moved: job.moved, skipped: job.skipped, destinationPublicId: destination.publicId };
}

/** A retried call after the import workspace is gone: report the finished move, if this owner made it. */
export async function finishedMove(db: Writer, userId: Id<"users">, importWorkspacePublicId: string) {
  const user = await db.get("users", userId);
  for (const id of [user?.startupPreference?.workspaceId, user?.personalWorkspaceId]) {
    if (!id) continue;
    const workspace = await db.get("workspaces", id);
    if (!workspace || workspace.ownerId !== userId) continue;
    const receipt = await db.query("operationReceipts").withIndex("by_workspace_actor_operation", q =>
      q.eq("workspaceId", id).eq("actorKey", "user:" + userId).eq("operationId", importWorkspacePublicId.toLowerCase())).unique();
    if (receipt && receipt.result.target?.kind !== "workspace") continue;
    if (receipt) return { done: true as const, moved: 0, skipped: 0, destinationPublicId: workspace.publicId, retried: true as const };
  }
  return null;
}
