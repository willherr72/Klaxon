import { makeFunctionReference } from "convex/server";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter, MutationCtx } from "../_generated/server";
import { validGrantedScopes } from "./connectionPolicy";
import { isSyncedStatus } from "./linearStatus";

export type PushScheduler = MutationCtx["scheduler"];
export const runStatusPush = makeFunctionReference<"action", { pushId: Id<"linearStatusPushes"> }, null>("linearStatusSync:run");

/** Whether a connection keeps task status and Linear workflow state in step. Writing needs the "write" scope. */
export function canSyncLinearStatus(connection: Doc<"integrationConnections"> | null): connection is Doc<"integrationConnections"> {
  return !!connection && connection.provider === "linear" && connection.state === "active" &&
    connection.linearStatusSync === true && connection.requestedScopes?.includes("write") === true &&
    validGrantedScopes("linear", connection.requestedScopes, connection.grantedScopes);
}

async function liveJob(db: DatabaseReader, row: Doc<"linearStatusPushes"> | null) {
  if (row?.state !== "pending" || row.jobId === undefined) return false;
  const job = await db.system.get(row.jobId);
  return job?.state.kind === "pending" || job?.state.kind === "inProgress";
}

export function statusPushFor(db: DatabaseReader, link: Doc<"externalLinks">) {
  return db.query("linearStatusPushes").withIndex("by_link", q => q.eq("linkId", link._id)).unique();
}

/**
 * Records that a task's status changed so its Linear issues follow. One row per mirrored issue holds the latest
 * request; the job reads the task's status when it runs, so a burst of changes sends only the last one.
 */
export async function queueLinearStatusPush(db: DatabaseWriter, scheduler: PushScheduler | undefined,
  task: Doc<"tasks">, status: string, now: number) {
  if (!isSyncedStatus(status)) return;
  const links = await db.query("externalLinks").withIndex("by_workspace_task_reference", q =>
    q.eq("workspaceId", task.workspaceId).eq("taskId", task._id).eq("provider", "linear").eq("relationship", "managed_mirror")).collect();
  for (const link of links) {
    if (link.removedAt !== undefined || !link.connectionId || !link.externalObjectId) continue;
    const connection = await db.get("integrationConnections", link.connectionId);
    if (!canSyncLinearStatus(connection) || connection.workspaceId !== task.workspaceId) continue;
    const row = await statusPushFor(db, link);
    const requestedAt = Math.max(now, (row?.requestedAt ?? 0) + 1);
    const running = await liveJob(db, row);
    const fields = { state: "pending" as const, requestedAt, updatedAt: now,
      ...(!running && { attempts: 0, jobId: undefined, outcome: undefined }) };
    const pushId = row?._id ?? await db.insert("linearStatusPushes", { workspaceId: task.workspaceId,
      connectionId: connection._id, linkId: link._id, taskId: task._id, ...fields, attempts: 0 });
    if (row) await db.patch("linearStatusPushes", row._id, fields);
    // A job already queued or running reads the newest status, or runs again when it sees a newer request.
    if (!running && scheduler) {
      const jobId = await scheduler.runAfter(0, runStatusPush, { pushId });
      await db.patch("linearStatusPushes", pushId, { jobId });
    }
  }
}

/**
 * True when a Linear observation must not move the task: Klaxon has a newer change on its way to Linear, or the
 * observation is no newer than Klaxon's own last write (its echo).
 */
export async function klaxonStatusWins(db: DatabaseReader, link: Doc<"externalLinks">, sourceUpdatedAt: number) {
  const row = await statusPushFor(db, link);
  if (!row) return false;
  if (await liveJob(db, row)) return true;
  return row.pushedSourceUpdatedAt !== undefined && sourceUpdatedAt <= row.pushedSourceUpdatedAt;
}
