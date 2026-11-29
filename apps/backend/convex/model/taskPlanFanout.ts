import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { calendarError, minuteMs, zonedClock, type Interval } from "./calendarTime";

const maxPublishedPlans = 32;
const maxEndpointReads = 256;
const maxNearbyRows = 256;
const maxDistinctOwners = 64;
const dayMs = 1440 * minuteMs;
const firstLocalYear = Date.parse("0001-01-01T00:00:00Z");
const afterLastLocalYear = Date.parse("+010000-01-01T00:00:00Z");

function reviewLimit(): never {
  return calendarError("TASK_PLAN_REVIEW_LIMIT", "Too many calendar records to check all affected published plans");
}

// All IANA civil dates are within one day of the UTC date. Clamp to the
// four-digit local dates accepted by the planner before formatting the keys.
export function possiblePlanDateWindow({ startAt, endAt }: Interval): Interval {
  return {
    startAt: Math.max(firstLocalYear, (Math.floor(startAt / dayMs) - 1) * dayMs),
    endAt: Math.min(afterLastLocalYear, (Math.ceil(endAt / dayMs) + 1) * dayMs),
  };
}

async function candidatePlans(db: DatabaseReader, workspaceId: Id<"workspaces">, taskId: Id<"tasks">, now: number) {
  const published = await db.query("dayPlans").withIndex("by_workspace_published", q =>
    q.eq("workspaceId", workspaceId).gt("publishedAt", undefined)).take(maxPublishedPlans + 1);
  if (published.length <= maxPublishedPlans) return published;

  const [earliest, latest] = await Promise.all([
    db.query("timeBlocks").withIndex("by_workspace_task", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId)).first(),
    db.query("timeBlocks").withIndex("by_workspace_task_end", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId).gt("endAt", now)).order("desc").first(),
  ]);
  if (!earliest || !latest) return [];
  const window = possiblePlanDateWindow({ startAt: earliest.startAt, endAt: latest.endAt });
  const candidates = new Map<Id<"dayPlans">, Doc<"dayPlans">>();
  if (window.startAt < window.endAt) {
    const first = new Date(window.startAt).toISOString().slice(0, 10);
    const last = new Date(window.endAt - 1).toISOString().slice(0, 10);
    const nearby = await db.query("dayPlans").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", workspaceId).gte("localDate", first).lte("localDate", last)).take(maxNearbyRows + 1);
    if (nearby.length > maxNearbyRows) reviewLimit();
    for (const plan of nearby) {
      if (plan.publishedAt !== undefined) candidates.set(plan._id, plan);
    }
    if (candidates.size > maxPublishedPlans) reviewLimit();
  }

  // A block can still belong to a plan outside its current interval. Seek to
  // the last end time of each distinct owner, skipping every block in between.
  let upper: Id<"dayPlans"> | undefined;
  for (let count = 0; ; count++) {
    const block: Doc<"timeBlocks"> | null = await db.query("timeBlocks").withIndex("by_workspace_task_plan_end", q => {
      const owners = q.eq("workspaceId", workspaceId).eq("taskId", taskId).gt("planId", undefined);
      return upper === undefined ? owners : owners.lt("planId", upper);
    }).order("desc").first();
    if (!block?.planId) break;
    if (count >= maxDistinctOwners) reviewLimit();
    upper = block.planId;
    if (block.endAt <= now || candidates.has(upper)) continue;
    const owner = await db.get("dayPlans", upper);
    if (owner?.workspaceId === workspaceId && owner.publishedAt !== undefined) candidates.set(owner._id, owner);
    if (candidates.size > maxPublishedPlans) reviewLimit();
  }
  return [...candidates.values()];
}

// When the forward block scan is too large, check the published plans instead.
// Exhausting either endpoint index proves that no matching block exists.
export async function publishedPlansForDenseTask(db: DatabaseReader, workspaceId: Id<"workspaces">,
  taskId: Id<"tasks">, now: number): Promise<Doc<"dayPlans">[]> {
  const published = await candidatePlans(db, workspaceId, taskId, now);
  let remaining = maxEndpointReads;

  async function hasOverlap(range: Interval) {
    const after = Math.max(now, range.startAt);
    const byEnd = db.query("timeBlocks").withIndex("by_workspace_task_end", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId).gt("endAt", after))[Symbol.asyncIterator]();
    const byStart = db.query("timeBlocks").withIndex("by_workspace_task", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId).lt("startAt", range.endAt)).order("desc")[Symbol.asyncIterator]();
    try {
      // Probe in alternating order so unrelated past or future blocks on one side
      // do not hide a small, conclusive result set on the other.
      while (remaining >= 2) {
        remaining -= 2;
        const [end, start] = await Promise.all([byEnd.next(), byStart.next()]);
        if (end.done || start.done) return false;
        if (end.value.startAt < range.endAt || start.value.endAt > after) return true;
      }
      return reviewLimit();
    } finally {
      await Promise.all([byEnd.return?.(), byStart.return?.()]);
    }
  }

  const affected: Doc<"dayPlans">[] = [];
  for (const plan of published) {
    const owned = await db.query("timeBlocks").withIndex("by_workspace_task_plan_end", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", taskId).eq("planId", plan._id).gt("endAt", now)).first();
    if (owned) {
      affected.push(plan);
      continue;
    }
    for (const range of zonedClock(plan.timezone).dateRanges(plan.localDate, 1)) {
      if (await hasOverlap(range)) {
        affected.push(plan);
        break;
      }
    }
  }
  return affected;
}
