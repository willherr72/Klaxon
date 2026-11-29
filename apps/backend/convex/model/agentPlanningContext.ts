import { compareValues, ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { pageArgs } from "./agentPagination";
import { blocksInRange, blockTask, compareIds, eventsInRange, outlookMayBeStale, preferenceRow, visibleEvent, visiblePreferences } from "./calendarStore";
import { addLocalDays, calendarError, calendarRange, zonedClock, type Interval } from "./calendarTime";
import { activeTaskStatuses, earlierPlannedCandidates, plannedCandidates, taskPriorities } from "./reads";
import { remindersInRange, storedOccurrence, triggerAt } from "./reminderStore";
import { dayPlanRow, hasMeetingConflict, hasStoredReplan, planReviewTasks } from "./scheduling";

export const planningContextArgs = v.object({ date: v.string(), timezone: v.string() });
export const earlierPlannedArgs = v.object({ beforeDate: v.string(), ...pageArgs });
const taskLimit = 20;
const taskSliceLimit = 4;
const stepLimit = 8;
const scheduleLimit = 40;
const followUpLimit = 20;

type Grant = { workspaceId: Id<"workspaces">; userId: Id<"users">; workspace: Pick<Doc<"workspaces">, "publicId" | "ownerId"> };

function section<T>(rows: T[], limit: number, incomplete = false) {
  return { items: rows.slice(0, limit), partial: incomplete || rows.length > limit };
}

async function calendarRows<T>(read: Promise<T[]>) {
  try {
    return { rows: await read, incomplete: false };
  } catch (error) {
    if (error instanceof ConvexError && (error.data as { code?: string } | null)?.code === "CALENDAR_RANGE_LIMIT") {
      return { rows: [] as T[], incomplete: true };
    }
    throw error;
  }
}

async function taskCandidates(db: DatabaseReader, workspaceId: Id<"workspaces">, date: string, until: string,
  endAt: number, dueFollowUps: Promise<Doc<"tasks">[]>) {
  const size = taskSliceLimit + 1;
  const statusSlices = Promise.all(activeTaskStatuses.map(async status => {
    const [dates, instants, planned, unplanned] = await Promise.all([
      db.query("tasks").withIndex("by_workspace_status_deadline_date", q => q.eq("workspaceId", workspaceId)
        .eq("status", status).gte("deadline.date", "").lt("deadline.date", until)).take(size),
      db.query("tasks").withIndex("by_workspace_status_deadline_at", q => q.eq("workspaceId", workspaceId)
        .eq("status", status).gte("deadline.at", -8.64e15).lt("deadline.at", endAt)).take(size),
      plannedCandidates(db, workspaceId, status, date, size),
      status === "waiting" ? [] : plannedCandidates(db, workspaceId, status, undefined, size),
    ]);
    return { deadlines: [dates, instants], planned, unplanned };
  }));
  const [byStatus, followUps, earlier] = await Promise.all([statusSlices, dueFollowUps,
    earlierPlannedCandidates(db, workspaceId, date, size)]);
  const groups = [byStatus.flatMap(result => result.deadlines), byStatus.map(result => result.planned),
    [followUps], [earlier], byStatus.map(result => result.unplanned)];
  const seen = new Set<string>();
  const items = [];
  for (const group of groups) {
    const ordered = group.flatMap(rows => rows.slice(0, taskSliceLimit)).sort((a, b) =>
      taskPriorities.indexOf(a.priority) - taskPriorities.indexOf(b.priority) ||
      a.rank - b.rank || compareValues(a.publicId, b.publicId));
    for (const task of ordered) {
      if (seen.has(task.publicId)) continue;
      seen.add(task.publicId);
      items.push(task);
    }
  }
  return section(items, taskLimit, groups.flat().some(rows => rows.length > taskSliceLimit));
}

async function taskSummary(db: DatabaseReader, task: Doc<"tasks">) {
  const { workspaceId, publicId, title, status, revision, updatedAt, priority, plannedDate, deadline,
    estimateMinutes, followUpDate, rank } = task;
  const steps = await db.query("taskSteps").withIndex("by_workspace_task_rank", q => q.eq("workspaceId", workspaceId)
    .eq("taskId", task._id)).take(stepLimit + 1);
  return { publicId, title, status, revision, updatedAt, priority, plannedDate, deadline, estimateMinutes, followUpDate, rank,
    steps: section(steps.map(({ publicId, title, completed, revision }) => ({ publicId, title, completed, revision })), stepLimit) };
}

async function portableTaskId(db: DatabaseReader, workspaceId: Id<"workspaces">, id: Id<"tasks"> | undefined) {
  const row = id === undefined ? null : await db.get("tasks", id);
  return row?.workspaceId === workspaceId ? row.publicId : undefined;
}

function requestedDay(date: string, timezone: string) {
  const clock = zonedClock(timezone);
  const day = calendarRange(date, 1, clock);
  if (day.startAt >= day.endAt) calendarError("INVALID_ARGUMENT", "This local date has no elapsed time");
  return { clock, day };
}

function pendingRecovery(db: DatabaseReader, grant: Grant, range: Interval) {
  return grant.workspace.ownerId === grant.userId && outlookMayBeStale(db, grant.workspaceId, grant.userId, range);
}

async function calendarFor(db: DatabaseReader, { workspaceId, userId }: Grant, range: Interval) {
  const [blocks, events] = await Promise.all([
    calendarRows(blocksInRange(db, workspaceId, range)), calendarRows(eventsInRange(db, workspaceId, userId, range)),
  ]);
  return { blocks, events };
}

async function dayPlanSummary(db: DatabaseReader, grant: Grant, plan: Doc<"dayPlans"> | null,
  requested: Interval, stale: boolean, calendar?: Awaited<ReturnType<typeof calendarFor>>) {
  if (!plan) return null;
  const focus = section(plan.focusTaskIds, taskLimit);
  let needsReplan: boolean | null = hasStoredReplan(plan);
  if (!needsReplan) {
    const range = calendarRange(plan.localDate, 1, zonedClock(plan.timezone));
    const sameDay = range.startAt === requested.startAt && range.endAt === requested.endAt;
    const [{ blocks, events }, planStale] = await Promise.all([
      sameDay && calendar ? calendar : calendarFor(db, grant, range),
      sameDay ? stale : pendingRecovery(db, grant, range),
    ]);
    needsReplan = hasMeetingConflict(blocks.rows, events.rows, range);
    if (!needsReplan && (planStale || blocks.incomplete || events.incomplete)) needsReplan = null;
  }
  const [ids, reviewTasks] = await Promise.all([
    Promise.all(focus.items.map(id => portableTaskId(db, grant.workspaceId, id))),
    planReviewTasks(db, plan),
  ]);
  return { publicId: plan.publicId, revision: plan.revision, timezone: plan.timezone,
    publishedAt: plan.publishedAt, focusTaskPublicIds: ids.filter(id => id !== undefined), focusPartial: focus.partial,
    briefing: plan.briefingUpdatedAt === undefined ? undefined : plan.briefing, briefingUpdatedAt: plan.briefingUpdatedAt,
    needsReplan, ...(reviewTasks && { reviewTasks }) };
}

export async function getAgentDayPlan(db: DatabaseReader, grant: Grant, { date, timezone }: Infer<typeof planningContextArgs>) {
  const { day } = requestedDay(date, timezone);
  const asOf = Date.now();
  const [plan, stale] = await Promise.all([dayPlanRow(db, grant.workspaceId, date), pendingRecovery(db, grant, day)]);
  return { workspacePublicId: grant.workspace.publicId, date, timezone, asOf, ...(stale && { outlookMayBeStale: true }),
    dayPlan: await dayPlanSummary(db, grant, plan, day, stale) };
}

export async function getAgentPlanningContext(db: DatabaseReader, grant: Grant, { date, timezone }: Infer<typeof planningContextArgs>) {
  const { workspace, workspaceId, userId } = grant;
  const { clock, day } = requestedDay(date, timezone);
  const asOf = Date.now();
  const dueFollowUps = db.query("tasks").withIndex("by_workspace_status_follow_up_date", q => q.eq("workspaceId", workspaceId)
    .eq("status", "waiting").gte("followUpDate", "").lte("followUpDate", date)).take(followUpLimit + 1);
  const [preferences, plan, candidates, calendar, reminders, followUps, stale] = await Promise.all([
    preferenceRow(db, workspaceId, userId), dayPlanRow(db, workspaceId, date),
    taskCandidates(db, workspaceId, date, addLocalDays(date, 1), day.endAt, dueFollowUps),
    calendarFor(db, grant, day),
    remindersInRange(db, workspaceId, ["pending", "snoozed"], day, scheduleLimit),
    dueFollowUps, pendingRecovery(db, grant, day),
  ]);
  const { blocks, events } = calendar;
  const blockSection = section(blocks.rows, scheduleLimit, blocks.incomplete);
  const meetingSection = section(events.rows, scheduleLimit, events.incomplete);
  const reminderSection = section(reminders.sort((a, b) => triggerAt(a) - triggerAt(b) ||
    compareIds(a.publicId, b.publicId)), scheduleLimit);
  const [tasks, portableBlocks, portableReminders, dayPlan] = await Promise.all([
    Promise.all(candidates.items.map(task => taskSummary(db, task))),
    Promise.all(blockSection.items.map(async block => {
      const { publicId, revision, title, startAt, endAt, locked, origin } = block;
      return { publicId, revision, title, startAt, endAt, locked, origin,
        planOwned: plan !== null && block.planId === plan._id,
        taskPublicId: await portableTaskId(db, workspaceId, blockTask(block)) };
    })),
    Promise.all(reminderSection.items.map(async reminder => {
      const { publicId, revision, title, state, dueAt, nextTriggerAt, timezone, taskId } = reminder;
      const [taskPublicId, occurrence] = await Promise.all([
        portableTaskId(db, workspaceId, taskId), storedOccurrence(db, reminder),
      ]);
      return { publicId, revision, title, state, dueAt, nextTriggerAt, timezone, taskPublicId,
        triggerAt: triggerAt(reminder), dormant: occurrence === null };
    })),
    dayPlanSummary(db, grant, plan, day, stale, calendar),
  ]);

  return {
    workspacePublicId: workspace.publicId, date, timezone: clock.timezone, ...day, asOf, ...(stale && { outlookMayBeStale: true }),
    tasks: { ...candidates, items: tasks }, blocks: { ...blockSection, items: portableBlocks },
    meetings: { ...meetingSection, items: meetingSection.items.map(visibleEvent) },
    reminders: { ...reminderSection, items: portableReminders }, preferences: visiblePreferences(preferences),
    followUps: section(followUps.map(({ publicId, title, followUpDate, revision }) =>
      ({ publicId, title, followUpDate, revision })), followUpLimit),
    dayPlan,
  };
}
