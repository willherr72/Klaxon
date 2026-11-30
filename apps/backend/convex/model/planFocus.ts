import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { addLocalDays, calendarError, zonedClock } from "./calendarTime";

const focusReadLimit = 512;
// Limit the extra writes in an atomic restore or a maintenance transaction.
export const focusIndexWriteBudget = 512;

type TaskId = Id<"tasks">;
type Plan = Doc<"dayPlans">;
type PlanKey = Pick<Plan, "_id" | "workspaceId" | "localDate">;

function coverage(count: number, total: number) {
  return count === total ? { focusIndexed: true as const, focusIndexCount: undefined }
    : { focusIndexed: undefined, focusIndexCount: count };
}

// Day-plan dates and workspace IDs are immutable. The plan owns the ordered
// list, while the reverse index records distinct published memberships only.
export async function updateFocusMemberships(db: DatabaseWriter, plan: PlanKey,
  before: TaskId[], after: TaskId[]) {
  const previous = new Set(before);
  const current = new Set(after);
  for (const taskId of previous) {
    if (current.has(taskId)) continue;
    const row = await db.query("dayPlanFocusTasks").withIndex("by_workspace_task_date_plan", q =>
      q.eq("workspaceId", plan.workspaceId).eq("taskId", taskId).eq("localDate", plan.localDate).eq("planId", plan._id)).unique();
    if (row) await db.delete("dayPlanFocusTasks", row._id);
  }
  for (const taskId of current) {
    if (!previous.has(taskId)) await db.insert("dayPlanFocusTasks", {
      workspaceId: plan.workspaceId, planId: plan._id, localDate: plan.localDate, taskId,
    });
  }
}

export async function replacePublishedFocus(db: DatabaseWriter, plan: PlanKey, previous: Plan | null, focusTaskIds: TaskId[]) {
  const before = previous?.publishedAt === undefined ? [] : previous.focusIndexed
    ? previous.focusTaskIds : previous.focusTaskIds.slice(0, previous.focusIndexCount ?? 0);
  // Preserve established coverage. A large legacy plan begins with one page
  // and remains visible to the fallback while subsequent pages are indexed.
  const fullyIndexed = previous?.focusIndexed && previous.publishedAt !== undefined;
  const count = fullyIndexed ? focusTaskIds.length : Math.min(focusTaskIds.length, Math.max(focusIndexWriteBudget, before.length));
  await updateFocusMemberships(db, plan, before, focusTaskIds.slice(0, count));
  await db.patch("dayPlans", plan._id, { focusTaskIds, ...coverage(count, focusTaskIds.length) });
}

export async function publishedFocusPlansForTask(db: DatabaseReader, workspaceId: Id<"workspaces">,
  taskId: TaskId, now: number): Promise<Plan[]> {
  // West of UTC a plan for the preceding civil date may still be current.
  const first = addLocalDays(new Date(now).toISOString().slice(0, 10), -1);
  const [memberships, legacy] = await Promise.all([
    db.query("dayPlanFocusTasks").withIndex("by_workspace_task_date_plan", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId).gte("localDate", first)).take(focusReadLimit + 1),
    db.query("dayPlans").withIndex("by_workspace_focus_indexed_date", q =>
      q.eq("workspaceId", workspaceId).eq("focusIndexed", undefined).gte("localDate", first)).take(focusReadLimit + 1),
  ]);
  if (memberships.length > focusReadLimit || legacy.length > focusReadLimit) {
    calendarError("TASK_PLAN_REVIEW_LIMIT", "Too many focus lists to check all affected published plans");
  }
  const indexedPlans = await Promise.all(memberships.map(row => db.get("dayPlans", row.planId)));
  const clocks = new Map<string, ReturnType<typeof zonedClock>>();
  return [...indexedPlans.filter(plan => plan?.focusIndexed), ...legacy].filter((plan): plan is Plan => {
    if (!plan || plan.workspaceId !== workspaceId || plan.publishedAt === undefined || !plan.focusTaskIds.includes(taskId)) return false;
    const clock = clocks.get(plan.timezone) ?? zonedClock(plan.timezone);
    clocks.set(plan.timezone, clock);
    return clock.dateRanges(plan.localDate, 1).some(range => range.endAt > now);
  });
}

export async function backfillPlanFocus(db: DatabaseWriter, workspaceId: Id<"workspaces">) {
  const legacy = await db.query("dayPlans").withIndex("by_workspace_focus_indexed_date", q =>
    q.eq("workspaceId", workspaceId).eq("focusIndexed", undefined)).take(32);
  let remaining = focusIndexWriteBudget;
  let updated = 0;
  for (const plan of legacy) {
    const tasks = plan.publishedAt === undefined ? [] : plan.focusTaskIds;
    const start = plan.focusIndexCount ?? 0;
    const end = Math.min(start + remaining, tasks.length);
    if (end === start && end < tasks.length) break;
    await updateFocusMemberships(db, plan, tasks.slice(0, start), tasks.slice(0, end));
    await db.patch("dayPlans", plan._id, coverage(end, tasks.length));
    remaining -= end - start;
    updated++;
  }
  return { updated };
}
