import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import type { AgentEndpoint } from "./agentEndpoints";
import { agentReason, portableAgentReceipt, requirePlanningOwner, type AgentGrant, type AgentOrigin } from "./agentOperations";
import { enforceAutonomy, ownerAutonomy } from "./autonomy";
import { boardColumns, boardMaxDays, type BoardCard, type Carry } from "./boardColumns";
import { accountSource } from "./calendarFeedParse";
import { feedCheckpoint } from "./calendarFeedStore";
import { outlookMayBeStale, preferenceRow, visiblePreferences } from "./calendarStore";
import { calendarError, calendarRange, zonedClock } from "./calendarTime";
import { canReadLinearMirror } from "./connectionPolicy";
import { requireExpectedRevision, runOperation } from "./operations";
import { taskByPublicId } from "./reads";
import { dayPlanRow } from "./scheduling";
import { applyTaskDomainCommand, checkPublicId } from "./taskDomain";
import { taskInverse } from "./taskUndo";
import { deadline as deadlineValue, localDate } from "./values";

/**
 * Direct Day Board control for agents: read the board exactly as the app draws it, put an existing card on a day
 * without a time block, and correct a deadline that an import invented. A planned date, a deadline and a time
 * block stay separate: placing a card never changes its deadline or its blocks.
 */

type Task = Doc<"tasks">;
type Clock = ReturnType<typeof zonedClock>;
const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
/** An imported deadline this close to the task's Klaxon 1 creation time suggests a placeholder. It is a signal, never proof. */
export const placeholderWindowMs = 60_000;

const operation = { reason: v.string(), operationId: v.string() };
export const getBoardArgs = v.object({ from: v.optional(v.string()), days: v.optional(v.number()) });
export const setPlannedDateArgs = v.object({
  ...operation, publicId: v.string(), expectedRevision: v.number(), plannedDate: v.union(v.string(), v.null()),
});
export const deadlineCorrectionArgs = v.object({ publicId: v.string() });
const correctedDeadline = v.union(v.null(), v.object({ kind: v.literal("date"), date: localDate }));
export const correctDeadlineArgs = v.object({
  ...operation, publicId: v.string(), expectedRevision: v.number(), expectedDeadline: deadlineValue, deadline: correctedDeadline,
});

export const agentBoardEndpoints = [
  { name: "get_board", path: "board/get", handler: "agentBoard:get", kind: "query", schema: getBoardArgs, scope: "planning:read",
    description: "Read the Day Board as the app shows it: one column per local day in the owner's time zone (from defaults to today, " +
      "up to 7 days), each card's position, why it is in that column (planned, or carried into today because it is overdue, " +
      "planned earlier or due for follow-up), its deadline and where that deadline came from, and conflicts. Also lists each " +
      "connected calendar with its freshness: a calendar that is not connected or is stale is unknown, not free." },
  { name: "set_planned_date", path: "board/plan", handler: "agentBoard:setPlannedDate", kind: "mutation",
    schema: setPlannedDateArgs, scope: "planning:apply",
    description: "Put one existing card on a local day (today or later), or clear its day with null, at its expected revision. " +
      "No estimate or time block is needed, and the deadline and blocks are never changed: a deadline before the day is " +
      "reported as a conflict. Returns the receipt and the card as the board now shows it. Undo with undo_change." },
  { name: "preview_deadline_correction", path: "tasks/deadline-correction", handler: "agentBoard:previewDeadline", kind: "query",
    schema: deadlineCorrectionArgs, scope: "tasks:read",
    description: "Show where a task's deadline came from, whether it is protected, and the evidence for correcting it. Only a " +
      "deadline imported from Klaxon 1 can be corrected, and only when the exact linked Linear issue confirms a different due " +
      "date or none. Other signals, such as a deadline equal to the creation time, only suggest the owner review it in the " +
      "app. Ask the owner before applying a proposal." },
  { name: "correct_imported_deadline", path: "tasks/correct-deadline", handler: "agentBoard:correctDeadline", kind: "mutation",
    schema: correctDeadlineArgs, scope: "tasks:write",
    description: "After the owner approves, apply the exact proposal from preview_deadline_correction: pass the current deadline " +
      "as expectedDeadline and the proposed deadline (null clears it). Deadlines set in Klaxon or by an integration are " +
      "never changed. Undo with undo_change." },
] as const satisfies readonly AgentEndpoint[];

// Where a deadline most likely came from. Klaxon stores no deadline provenance, so this is read from the task.
export type DeadlineSource = "klaxon" | "integration" | "legacy_import";

/**
 * Deadlines Klaxon 1 imported carry no time zone, and ones entered in Klaxon always name the zone they were entered in,
 * so a time-zone-less instant on an imported task was never re-entered. Signals point the owner at deadlines to review.
 */
export function deadlineSource(task: Pick<Task, "deadline" | "source" | "createdAt">) {
  const { deadline, source } = task;
  if (!deadline) return undefined;
  if (source?.kind === "legacy" && deadline.kind === "instant" && deadline.timezone === undefined) {
    const signals = ["imported_without_time_zone", ...(Math.abs(deadline.at - task.createdAt) <= placeholderWindowMs
      ? ["equals_creation_time"] : [])];
    return { source: "legacy_import" as DeadlineSource, signals };
  }
  return { source: (source?.kind === "integration" ? "integration" : "klaxon") as DeadlineSource, signals: [] as string[] };
}

/** The deadline as a local date in the owner's zone, for comparing with planned dates. */
function deadlineDate(deadline: Task["deadline"], clock: Clock) {
  if (!deadline) return undefined;
  return deadline.kind === "date" ? deadline.date : clock.date(deadline.at - 1);
}

function deadlinePassed(deadline: Task["deadline"], clock: Clock, now: number) {
  if (!deadline) return false;
  return deadline.kind === "date" ? deadline.date < clock.date(now) : deadline.at <= now;
}

const why: Record<Carry, string> = { due: "overdue_or_due_today", earlier: "planned_earlier", followUp: "follow_up_due" };

function conflicts(task: Task, clock: Clock, now: number) {
  const found: string[] = [];
  if (task.status === "done" || task.status === "archived") return found;
  if (deadlinePassed(task.deadline, clock, now)) found.push("deadline_passed");
  const due = deadlineDate(task.deadline, clock);
  if (due && task.plannedDate && due < task.plannedDate) found.push("deadline_before_planned_date");
  return found;
}

function card({ doc, carry, reference }: BoardCard, position: number, clock: Clock, now: number) {
  const { publicId, revision, title, status, priority, rank, plannedDate, deadline, estimateMinutes, followUpDate,
    waitingPerson, waitingReason } = doc;
  const source = deadlineSource(doc);
  return { publicId, revision, title, status, priority, rank, position, plannedDate, estimateMinutes, followUpDate,
    waitingPerson, waitingReason, deadline, ...(source && { deadlineSource: source.source,
      ...(source.signals.length && { deadlineSignals: source.signals }) }),
    inColumnBecause: carry ? why[carry] : doc.status === "done" ? "completed_from_plan" : "planned",
    conflicts: conflicts(doc, clock, now), ...(reference && { reference }) };
}

/** Each connected calendar and whether its availability can be trusted for the coming days. */
async function calendarSources(db: DatabaseReader, workspaceId: Id<"workspaces">, ownerId: Id<"users">, now: number,
  range: { startAt: number; endAt: number }) {
  const states = ["active", "paused", "reauthorization_required"] as const;
  const query = (provider: "ical" | "outlook") => Promise.all(states.map(state => db.query("integrationConnections")
    .withIndex("by_workspace_user_provider_state", q => q.eq("workspaceId", workspaceId).eq("userId", ownerId)
      .eq("provider", provider).eq("state", state)).take(16))).then(rows => rows.flat());
  const [links, signIns, signInStale] = await Promise.all([query("ical"), query("outlook"),
    outlookMayBeStale(db, workspaceId, ownerId, range)]);
  const feeds = await Promise.all(links.map(async row => {
    const feed = (await feedCheckpoint(db, row))?.icalFeed;
    const lastReadAt = feed?.lastSuccessAt ?? null;
    // Feeds are read every 15 minutes; two hours without a read means something is wrong.
    const stale = row.state !== "active" || lastReadAt === null || now - lastReadAt > 2 * hourMs;
    return { kind: "calendar_link" as const, service: accountSource(row.accountId), label: row.label ?? null, state: row.state,
      lastReadAt, lastError: feed?.lastError ?? null, stale,
      covers: lastReadAt === null ? null : { from: lastReadAt - 14 * dayMs, to: lastReadAt + 180 * dayMs } };
  }));
  const outlook = signIns.map(row => ({ kind: "outlook_sign_in" as const, service: "outlook" as const, label: row.label ?? null,
    state: row.state, stale: row.state !== "active" || signInStale }));
  const all = [...feeds, ...outlook];
  return { sources: all, outlookConnected: all.some(row => row.service === "outlook" && row.state === "active" && !row.stale),
    googleConnected: all.some(row => row.service === "google" && row.state === "active" && !row.stale) };
}

export async function getAgentBoard(db: DatabaseReader, grant: AgentGrant, { from, days = boardMaxDays }: Infer<typeof getBoardArgs>) {
  requirePlanningOwner(grant);
  const { workspace, workspaceId, userId } = grant;
  const [{ timezone, policy }, preferences] = await Promise.all([ownerAutonomy(db, workspaceId), preferenceRow(db, workspaceId, userId)]);
  const clock = zonedClock(timezone);
  const now = Date.now();
  const today = clock.date(now);
  const start = from ?? today;
  calendarRange(start, 1, clock);
  const columns = await boardColumns(db, { workspaceId, role: "owner", userId, from: start, days,
    today: { localDate: today, timezone } });
  const range = calendarRange(start, columns.length, clock);
  const visible = visiblePreferences(preferences);
  return {
    workspacePublicId: workspace.publicId, timezone, today, asOf: now, from: start,
    columns: columns.map(column => ({ localDate: column.localDate, isToday: column.localDate === today, partial: column.partial,
      cards: column.cards.map((entry, index) => card(entry, index, clock, now)) })),
    calendars: await calendarSources(db, workspaceId, userId, now, range),
    rules: { planApplication: policy.planApplication, autonomySchedule: policy.schedule, workHours: visible.workHours,
      breaks: visible.breaks, bufferMinutes: visible.bufferMinutes, lockManuallyMovedBlocks: visible.lockManuallyMovedBlocks },
  };
}

/** Where a card shows on the board after a change: its planned day, and today when it is carried there. */
async function placement(db: DatabaseReader, task: Task, clock: Clock, now: number) {
  const today = clock.date(now);
  const todayEnd = calendarRange(today, 1, clock).endAt;
  const open = task.status !== "done" && task.status !== "archived";
  const due = open && !!task.deadline && (task.deadline.kind === "date" ? task.deadline.date <= today : task.deadline.at < todayEnd);
  const earlier = open && !!task.plannedDate && task.plannedDate < today;
  const followUp = task.status === "waiting" && !!task.followUpDate && task.followUpDate <= today;
  const carry: Carry | undefined = task.plannedDate === today ? undefined : due ? "due" : earlier ? "earlier" : followUp ? "followUp" : undefined;
  const blocks = await db.query("timeBlocks").withIndex("by_workspace_task_lock_end", q =>
    q.eq("workspaceId", task.workspaceId).eq("taskId", task._id)).take(20);
  return { plannedDate: task.plannedDate ?? null, showsInToday: task.plannedDate === today || carry !== undefined,
    ...(carry && { todayBecause: why[carry] }), conflicts: conflicts(task, clock, now),
    timeBlocks: blocks.filter(block => block.endAt > now).map(({ publicId, startAt, endAt, locked }) => ({ publicId, startAt, endAt, locked })) };
}

export async function setAgentPlannedDate(db: DatabaseWriter, grant: AgentGrant,
  { publicId, expectedRevision, plannedDate, operationId, reason }: Infer<typeof setPlannedDateArgs>, origin: AgentOrigin) {
  requirePlanningOwner(grant);
  checkPublicId(publicId);
  const { workspace, workspaceId, actor } = grant;
  const checkedReason = agentReason(reason);
  const receipt = await runOperation(db, { workspace, actor, origin, operationId, action: "planning.setPlannedDate",
    targetPublicId: publicId, expectedRevision, input: { plannedDate, reason: checkedReason },
  }, async ({ db, now }) => {
    const { timezone } = await ownerAutonomy(db, workspaceId);
    const clock = zonedClock(timezone);
    const task = await taskByPublicId(db, workspaceId, publicId);
    if (!task) calendarError("TASK_UNAVAILABLE");
    requireExpectedRevision(expectedRevision, task.revision);
    if (task.status === "done" || task.status === "archived") calendarError("INVALID_STATE", "Only unfinished cards can be placed");
    if (plannedDate !== null) {
      const day = calendarRange(plannedDate, 1, clock);
      if (day.endAt <= now) calendarError("INVALID_ARGUMENT", "Place cards on today or a later local date");
    }
    if (task.plannedDate === (plannedDate ?? undefined)) calendarError("INVALID_ARGUMENT", "The card is already on that day");
    // A locked block is the owner's commitment to a time; moving the card's day out from under it needs the owner.
    const locked = await db.query("timeBlocks").withIndex("by_workspace_task_lock_end", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", task._id).eq("locked", true).gt("endAt", now)).first();
    if (locked) calendarError("BLOCK_LOCKED", "The card has a locked calendar block");
    await enforceAutonomy(db, workspaceId, [task], now, "apply");
    const command = { kind: "task.update" as const, publicId, expectedRevision, patch: { plannedDate } };
    const change = await applyTaskDomainCommand(db, workspaceId, command);
    for (const date of [task.plannedDate, plannedDate]) {
      if (!date) continue;
      const plan = await dayPlanRow(db, workspaceId, date);
      // The task command already invalidates published plans.
      if (plan && plan.publishedAt === undefined && !plan.needsReplan) {
        await db.patch("dayPlans", plan._id, { needsReplan: true, updatedAt: now, revision: plan.revision + 1 });
      }
    }
    return { ...change, beforeRevision: expectedRevision, agentReason: checkedReason,
      inverse: taskInverse(task, command, change.revision) };
  });
  const [result, task, { timezone }] = await Promise.all([portableAgentReceipt(db, receipt),
    taskByPublicId(db, workspaceId, publicId), ownerAutonomy(db, workspaceId)]);
  if (!task) throw new Error("Placed task is unavailable");
  return { ...result, board: await placement(db, task, zonedClock(timezone), Date.now()) };
}

async function linearEvidence(db: DatabaseReader, task: Task, ownerId: Id<"users">) {
  const links = await db.query("externalLinks").withIndex("by_workspace_removed_task", q =>
    q.eq("workspaceId", task.workspaceId).eq("removedAt", undefined).eq("taskId", task._id)).take(8);
  for (const link of links) {
    if (link.provider !== "linear" || link.relationship !== "managed_mirror" || !link.connectionId) continue;
    const connection = await db.get("integrationConnections", link.connectionId);
    if (!await canReadLinearMirror(db, connection, task.workspaceId, ownerId)) continue;
    // Only a mirror the sync filled while the issue was assigned speaks for Linear; a withdrawn one keeps stale fields.
    const confirmed = !!link.cached?.title && link.cached.status !== "Deleted" && link.cached.status !== "Unassigned";
    return { issue: link.label ?? null, issueId: link.externalObjectId ?? null, url: link.canonicalUrl ?? null,
      confirmed, dueDate: link.cached?.deadlineDate ?? null, refreshedAt: link.refreshedAt ?? null };
  }
  return undefined;
}

/** The evidence for correcting a task's deadline, and the correction it supports. */
export async function deadlineCorrection(db: DatabaseReader, task: Task, ownerId: Id<"users">) {
  const source = deadlineSource(task);
  const linear = await linearEvidence(db, task, ownerId);
  const legacy = task.source?.kind === "legacy" ? task.source : undefined;
  const evidence = { createdAt: task.createdAt, ...(legacy && { importedFrom: legacy.source, ...(legacy.externalId && {
    importedExternalId: legacy.externalId }) }), ...(linear && { linear }) };
  const base = { publicId: task.publicId, revision: task.revision, deadline: task.deadline ?? null,
    deadlineSource: source?.source ?? null, signals: source?.signals ?? [], evidence };
  if (!task.deadline) return { ...base, correctable: false as const, protection: "NO_DEADLINE" };
  if (source?.source !== "legacy_import") {
    return { ...base, correctable: false as const,
      protection: source?.source === "integration" ? "SET_BY_INTEGRATION" : "SET_IN_KLAXON" };
  }
  if (linear?.confirmed) {
    const proposed = linear.dueDate === null ? null : { kind: "date" as const, date: linear.dueDate };
    return { ...base, correctable: true as const, basis: linear.dueDate === null ? "LINEAR_HAS_NO_DUE_DATE" : "LINEAR_DUE_DATE_DIFFERS",
      proposedDeadline: proposed };
  }
  // Without the source's word, signals only suggest a review: the owner decides in the app.
  return { ...base, correctable: false as const, protection: linear ? "LINEAR_UNCONFIRMED" : "OWNER_REVIEW_REQUIRED" };
}

export async function previewAgentDeadline(db: DatabaseReader, grant: AgentGrant, { publicId }: Infer<typeof deadlineCorrectionArgs>) {
  requirePlanningOwner(grant);
  checkPublicId(publicId);
  const task = await taskByPublicId(db, grant.workspaceId, publicId);
  if (!task) throw new ConvexError("NOT_FOUND");
  return deadlineCorrection(db, task, grant.workspace.ownerId);
}

function sameDeadline(a: Task["deadline"] | null, b: Task["deadline"] | null) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export async function correctAgentDeadline(db: DatabaseWriter, grant: AgentGrant,
  { publicId, expectedRevision, expectedDeadline, deadline, operationId, reason }: Infer<typeof correctDeadlineArgs>, origin: AgentOrigin) {
  requirePlanningOwner(grant);
  checkPublicId(publicId);
  const { workspace, workspaceId, actor } = grant;
  const checkedReason = agentReason(reason);
  const receipt = await runOperation(db, { workspace, actor, origin, operationId, action: "planning.correctDeadline",
    targetPublicId: publicId, expectedRevision, input: { expectedDeadline, deadline, reason: checkedReason },
  }, async ({ db, now }) => {
    const task = await taskByPublicId(db, workspaceId, publicId);
    if (!task) throw new ConvexError("NOT_FOUND");
    requireExpectedRevision(expectedRevision, task.revision);
    if (!sameDeadline(task.deadline, expectedDeadline)) throw new ConvexError({ code: "DEADLINE_CHANGED", deadline: task.deadline ?? null });
    const proposal = await deadlineCorrection(db, task, workspace.ownerId);
    if (!proposal.correctable) throw new ConvexError({ code: "TASK_DEADLINE_PROTECTED", protection: proposal.protection });
    if (!sameDeadline(proposal.proposedDeadline, deadline)) {
      throw new ConvexError({ code: "DEADLINE_CORRECTION_MISMATCH", proposedDeadline: proposal.proposedDeadline });
    }
    await enforceAutonomy(db, workspaceId, [task], now, "apply");
    const command = { kind: "task.update" as const, publicId, expectedRevision, patch: { deadline } };
    const change = await applyTaskDomainCommand(db, workspaceId, command);
    return { ...change, beforeRevision: expectedRevision, agentReason: checkedReason,
      inverse: taskInverse(task, command, change.revision) };
  });
  const [result, task, { timezone }] = await Promise.all([portableAgentReceipt(db, receipt),
    taskByPublicId(db, workspaceId, publicId), ownerAutonomy(db, workspaceId)]);
  if (!task) throw new Error("Corrected task is unavailable");
  return { ...result, board: await placement(db, task, zonedClock(timezone), Date.now()) };
}

