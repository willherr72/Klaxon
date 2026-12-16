import { compareValues, ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { addLocalDays, calendarRange, zonedClock } from "./calendarTime";
import { canReadLinearMirror } from "./connectionPolicy";
import { activeTaskStatuses, earlierPlannedCandidates, taskPriorities } from "./reads";

/**
 * The Day Board's columns, shared by the app's Board and the agent's get_board so both see the same cards in the
 * same order: one column per local day, open work by priority and rank, then tasks completed from the plan or Backlog.
 */

type Task = Doc<"tasks">;
/** Cards per column. Today also gathers overdue and carried-over work, so it must hold a busy day. */
export const boardDayLimit = 100;
export const boardMaxDays = 7;
export type BoardReference = { provider: "linear" | "github"; label: string; url: string };
/** Why an unplanned-for-today task appears in today's column, as the Today page showed it. */
export type Carry = "earlier" | "due" | "followUp";
export type BoardCard = { doc: Task; carry?: Carry; reference?: BoardReference };

/** A short external reference for a board card. Linear mirrors follow links.list privacy: only their owner sees them. */
async function boardReference(db: DatabaseReader, task: Task, role: string, userId: Id<"users">,
  linear: Map<string, Promise<boolean>>): Promise<BoardReference | undefined> {
  const links = await db.query("externalLinks").withIndex("by_workspace_removed_task", q =>
    q.eq("workspaceId", task.workspaceId).eq("removedAt", undefined).eq("taskId", task._id)).take(8);
  for (const link of links) {
    if (link.provider !== "linear" || link.relationship !== "managed_mirror" || !link.connectionId || !link.label
        || !link.canonicalUrl || role !== "owner") continue;
    const key = link.connectionId;
    if (!linear.has(key)) {
      linear.set(key, db.get("integrationConnections", link.connectionId)
        .then(source => canReadLinearMirror(db, source, task.workspaceId, userId)));
    }
    if (await linear.get(key)) return { provider: "linear", label: link.label, url: link.canonicalUrl };
  }
  for (const link of links) {
    if (!link.githubPrKey || !link.canonicalUrl) continue;
    const [repository, number] = link.githubPrKey.split("#");
    // Keep the repository's display casing from the stored URL; the lowercased key is the fallback.
    let name = repository.split("/")[1] ?? repository;
    try {
      const path = new URL(link.canonicalUrl).pathname.split("/");
      if (path[2] && path[2].toLowerCase() === name) name = path[2];
    } catch { /* keep the key's name */ }
    return { provider: "github", label: name + " #" + number, url: link.canonicalUrl };
  }
  return undefined;
}

/**
 * Open work that belongs on today without being planned for it: unfinished tasks planned on an earlier day,
 * deadlines due by the end of today (overdue included), and waiting tasks whose follow-up date has arrived.
 * A task the owner planned for a later day stays on that day, flagged overdue there, rather than showing twice.
 */
async function carriedForToday(db: DatabaseReader, workspaceId: Id<"workspaces">, localDate: string, endAt: number) {
  const size = boardDayLimit + 1;
  const [earlier, due, followUps] = await Promise.all([
    earlierPlannedCandidates(db, workspaceId, localDate, size),
    Promise.all(activeTaskStatuses.map(status => Promise.all([
      db.query("tasks").withIndex("by_workspace_status_deadline_date", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.date", "").lte("deadline.date", localDate)).take(size),
      db.query("tasks").withIndex("by_workspace_status_deadline_at", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.at", -8.64e15).lt("deadline.at", endAt)).take(size),
    ]))),
    db.query("tasks").withIndex("by_workspace_status_follow_up_date", q =>
      q.eq("workspaceId", workspaceId).eq("status", "waiting").gte("followUpDate", "").lte("followUpDate", localDate)).take(size),
  ]);
  const carried = new Map<string, { doc: Task; carry: Carry }>();
  // A due date says more than an earlier plan, and both more than a follow-up.
  for (const doc of due.flat(2)) if (!(doc.plannedDate && doc.plannedDate > localDate)) carried.set(doc.publicId, { doc, carry: "due" });
  for (const doc of earlier) if (!carried.has(doc.publicId)) carried.set(doc.publicId, { doc, carry: "earlier" });
  for (const doc of followUps) if (!carried.has(doc.publicId)) carried.set(doc.publicId, { doc, carry: "followUp" });
  return carried;
}

/** A completed task has exactly one column. Preserve the planned-day fallback for all older tasks. */
export async function completedForDay(db: DatabaseReader, workspaceId: Id<"workspaces">, localDate: string, limit: number) {
  const [planned, finishedOnDay] = await Promise.all([
    db.query("tasks").withIndex("by_workspace_status_completion_plan", q => q.eq("workspaceId", workspaceId)
      .eq("status", "done").eq("backlogCompletedOn", undefined).eq("plannedDate", localDate)).take(limit),
    db.query("tasks").withIndex("by_workspace_status_completion_plan", q => q.eq("workspaceId", workspaceId)
      .eq("status", "done").eq("backlogCompletedOn", localDate)).take(limit),
  ]);
  return [...planned, ...finishedOnDay];
}

/** Planned work for consecutive local days, one column per day. Each column is bounded; `partial` reports more rows than shown. */
export async function boardColumns(db: DatabaseReader, { workspaceId, role, userId, from, days, today }: {
  workspaceId: Id<"workspaces">; role: string; userId: Id<"users">; from: string; days: number;
  /** The viewer's today. Its column also lists carried-over, due and follow-up work. */
  today?: { localDate: string; timezone: string };
}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > boardMaxDays) {
    throw new ConvexError({ code: "INVALID_ARGUMENT", field: "days" });
  }
  const dates = Array.from({ length: days }, (_, offset) => addLocalDays(from, offset));
  const todayEnd = today && calendarRange(today.localDate, 1, zonedClock(today.timezone)).endAt;
  const linear = new Map<string, Promise<boolean>>();
  return Promise.all(dates.map(async localDate => {
    // Earlier open plans already belong to Today, even if this page only shows past days.
    // Skip those index reads entirely so they cannot crowd completed cards out of the day limit.
    const past = today && localDate < today.localDate;
    const [slices, done, carried] = await Promise.all([
      past ? [] : Promise.all(activeTaskStatuses.map(status => db.query("tasks")
        .withIndex("by_workspace_status_planned_rank", q =>
          q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", localDate))
        .take(boardDayLimit + 1))),
      completedForDay(db, workspaceId, localDate, boardDayLimit + 1),
      todayEnd !== undefined && localDate === today!.localDate
        ? carriedForToday(db, workspaceId, localDate, todayEnd) : new Map<string, { doc: Task; carry: Carry }>(),
    ]);
    const planned = slices.flat();
    for (const doc of planned) carried.delete(doc.publicId);
    const open = [...planned, ...Array.from(carried.values(), entry => entry.doc)].sort((a, b) =>
      taskPriorities.indexOf(a.priority) - taskPriorities.indexOf(b.priority) || a.rank - b.rank ||
      compareValues(a.publicId, b.publicId));
    const docs = [...open, ...done];
    const shown = docs.slice(0, boardDayLimit);
    const cards: BoardCard[] = await Promise.all(shown.map(async doc => {
      const carry = carried.get(doc.publicId)?.carry;
      const reference = await boardReference(db, doc, role, userId, linear);
      return { doc, ...(carry && { carry }), ...(reference && { reference }) };
    }));
    return { localDate, cards, partial: docs.length > boardDayLimit };
  }));
}
