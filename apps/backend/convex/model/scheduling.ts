import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { blocksInRange, blockTask, compareIds, eventsInRange, isBusy, outlookMayBeStale, preferenceRow, visiblePreferences } from "./calendarStore";
import { addLocalDays, calendarRange, localWeekday, minuteMs, overlaps, zonedClock, type Interval } from "./calendarTime";
import { taskByPublicId } from "./reads";
import { possiblePlanDateWindow, publishedPlansForDenseTask } from "./taskPlanFanout";
import { publishedFocusPlansForTask } from "./planFocus";

type DayPlan = Doc<"dayPlans">;
type PlanRevision = Doc<"planRevisions">;
type Summary = NonNullable<PlanRevision["previewSummary"]>;
type Task = Doc<"tasks">;
type Block = Doc<"timeBlocks">;
type TaskPlanFields = Pick<Task, "plannedDate" | "deadline" | "estimateMinutes" | "status" | "priority">;
const maxTrackedStaleTasks = 128;
const taskBlockReadLimit = 512;
const nearbyPlanReadLimit = 512;

export function dayPlanRow(db: DatabaseReader, workspaceId: Id<"workspaces">, localDate: string) {
  return db.query("dayPlans").withIndex("by_workspace_local_date", q =>
    q.eq("workspaceId", workspaceId).eq("localDate", localDate)).unique();
}

export function hasStoredReplan(plan: DayPlan) {
  return Boolean(plan.needsReplan || plan.staleTaskPublicIds?.length);
}

export async function planReviewTasks(db: DatabaseReader, plan: DayPlan | null) {
  if (!plan?.staleTaskPublicIds?.length) return undefined;
  const limit = 8;
  const ids = [...new Set(plan.staleTaskPublicIds)];
  const rows = await Promise.all(ids.slice(0, limit + 1).map(id => taskByPublicId(db, plan.workspaceId, id)));
  const items = rows.flatMap(task => task ? [{ publicId: task.publicId, title: task.title }] : []).slice(0, limit);
  return { items, partial: items.length < ids.length };
}

export function staleTaskFields(plan: DayPlan, publicId: string | undefined) {
  if (!publicId) return { needsReplan: true };
  const stale = plan.staleTaskPublicIds ?? [];
  if (stale.includes(publicId)) return {};
  if (stale.length >= maxTrackedStaleTasks) return plan.needsReplan ? {} : { needsReplan: true };
  return { staleTaskPublicIds: [...stale, publicId] };
}

async function plansForTaskBlocks(db: DatabaseReader, workspaceId: Id<"workspaces">, taskId: Id<"tasks">, now: number) {
  const blocks = await db.query("timeBlocks").withIndex("by_workspace_task_end", q =>
    q.eq("workspaceId", workspaceId).eq("taskId", taskId).gt("endAt", now)).take(taskBlockReadLimit + 1);
  if (blocks.length > taskBlockReadLimit) return publishedPlansForDenseTask(db, workspaceId, taskId, now);

  // A block can belong to a plan even after it moves off the plan's date.
  const owners = new Set(blocks.flatMap(block => block.planId ? [block.planId] : []));
  const plans = await Promise.all([...owners].map(id => db.get("dayPlans", id)));
  const occupied = merged(blocks);
  const windows = merged(occupied.map(possiblePlanDateWindow));
  let remaining = nearbyPlanReadLimit;
  const clocks = new Map<string, ReturnType<typeof zonedClock>>();
  for (const { startAt, endAt } of windows) {
    const first = new Date(startAt).toISOString().slice(0, 10);
    const last = new Date(endAt - 1).toISOString().slice(0, 10);
    const nearby = await db.query("dayPlans").withIndex("by_workspace_local_date", q =>
      q.eq("workspaceId", workspaceId).gte("localDate", first).lte("localDate", last)).take(remaining + 1);
    if (nearby.length > remaining) return publishedPlansForDenseTask(db, workspaceId, taskId, now);
    remaining -= nearby.length;
    for (const plan of nearby) {
      if (plan.publishedAt === undefined || owners.has(plan._id)) continue;
      const clock = clocks.get(plan.timezone) ?? zonedClock(plan.timezone);
      clocks.set(plan.timezone, clock);
      if (clock.dateRanges(plan.localDate, 1).some(day => occupied.some(block => overlaps(day, block)))) plans.push(plan);
    }
  }
  return plans;
}

export async function markTaskPlansStale(db: DatabaseWriter,
  task: Pick<Task, "publicId" | "workspaceId"> & Partial<Pick<Task, "_id"> & TaskPlanFields>,
  changes: Partial<TaskPlanFields>, now: number, reviewedPlanId?: Id<"dayPlans">) {
  const after = { ...task, ...changes };
  const beforeDeadline = task.deadline;
  const afterDeadline = after.deadline;
  const changedDeadline = beforeDeadline?.kind === "date" && afterDeadline?.kind === "date"
    ? beforeDeadline.date !== afterDeadline.date
    : beforeDeadline?.kind === "instant" && afterDeadline?.kind === "instant"
      ? beforeDeadline.at !== afterDeadline.at : beforeDeadline?.kind !== afterDeadline?.kind;
  if (!changedDeadline && after.plannedDate === task.plannedDate && after.estimateMinutes === task.estimateMinutes &&
      after.status === task.status && after.priority === task.priority) return;

  const { workspaceId } = task;
  const dates = new Set([task.plannedDate, after.plannedDate].filter(date => date !== undefined));
  const deadlines = [beforeDeadline, afterDeadline];
  const workspace = deadlines.some(deadline => deadline?.kind === "instant")
    ? await db.get("workspaces", workspaceId) : null;
  const settings = workspace ? await preferenceRow(db, workspaceId, workspace.ownerId) : null;
  for (const deadline of deadlines) {
    if (deadline?.kind === "date") dates.add(deadline.date);
    if (deadline?.kind === "instant") dates.add(zonedClock(visiblePreferences(settings).timezone).date(deadline.at));
  }

  const [datePlans, blockPlans, focusPlans] = await Promise.all([
    Promise.all([...dates].map(date => dayPlanRow(db, workspaceId, date))),
    task._id ? plansForTaskBlocks(db, workspaceId, task._id, now) : [],
    task._id ? publishedFocusPlansForTask(db, workspaceId, task._id, now) : [],
  ]);
  const plans = [...datePlans, ...blockPlans, ...focusPlans];
  for (const plan of new Map(plans.flatMap(plan => plan ? [[plan._id, plan] as const] : [])).values()) {
    if (plan.workspaceId !== workspaceId || plan.publishedAt === undefined || plan._id === reviewedPlanId) continue;
    const fields = staleTaskFields(plan, task.publicId);
    if (!Object.keys(fields).length) continue;
    await db.patch("dayPlans", plan._id, {
      ...fields, updatedAt: now, revision: plan.revision + 1,
    });
  }
}

export function hasMeetingConflict(blocks: Block[], events: Awaited<ReturnType<typeof eventsInRange>>, day: Interval) {
  const busy = events.filter(({ event }) => isBusy(event) && overlaps(event, day));
  return blocks.some(block => busy.some(({ event }) => overlaps(block, event) &&
    Math.max(block.startAt, event.startAt) < day.endAt && Math.min(block.endAt, event.endAt) > day.startAt));
}

export async function visibleDayPlan(db: DatabaseReader, workspaceId: Id<"workspaces">, userId: Id<"users">, localDate: string) {
  const stored = await dayPlanRow(db, workspaceId, localDate);
  if (!stored) return null;
  const { focusIndexed, focusIndexCount, ...plan } = stored;
  if (hasStoredReplan(plan)) return { ...plan, needsReplan: true };
  const range = calendarRange(localDate, 1, zonedClock(plan.timezone));
  const [blocks, events] = await Promise.all([
    blocksInRange(db, workspaceId, range), eventsInRange(db, workspaceId, userId, range),
  ]);
  return { ...plan, needsReplan: hasMeetingConflict(blocks, events, range) };
}

export async function planningContext(db: DatabaseReader, workspaceId: Id<"workspaces">,
  userId: Id<"users">, localDate: string, tasks: Task[], plan: DayPlan | null, includeCalendar = true) {
  const [row, workspace] = await Promise.all([
    preferenceRow(db, workspaceId, userId), includeCalendar ? db.get("workspaces", workspaceId) : null,
  ]);
  const settings = visiblePreferences(row);
  const clock = zonedClock(settings.timezone);
  const day = calendarRange(localDate, 1, clock);
  const buffer = settings.bufferMinutes * minuteMs;
  const search = { startAt: day.startAt - buffer, endAt: day.endAt + buffer };
  const [blocks, events, outlookStale] = includeCalendar ? await Promise.all([
    blocksInRange(db, workspaceId, search), eventsInRange(db, workspaceId, userId, search),
    workspace?.ownerId === userId && outlookMayBeStale(db, workspaceId, userId, search),
  ]) : [[], [], false];
  const dependencies: PlanRevision["dependencies"] = [];
  if (row) dependencies.push({ target: { kind: "preferences", id: row._id }, revision: row.revision });
  if (plan) dependencies.push({ target: { kind: "day_plan", id: plan._id }, revision: plan.revision });
  for (const { _id, revision } of tasks) dependencies.push({ target: { kind: "task", id: _id }, revision });
  for (const { _id, revision } of blocks) dependencies.push({ target: { kind: "time_block", id: _id }, revision });
  const connections = new Set<Id<"integrationConnections">>();
  for (const { event, connection } of events) {
    dependencies.push({ target: { kind: "calendar_event", id: event._id }, revision: event.revision });
    if (!connections.has(connection._id)) {
      dependencies.push({ target: { kind: "connection", id: connection._id }, revision: connection.revision });
      connections.add(connection._id);
    }
  }
  dependencies.sort((a, b) => compareIds(a.target.kind, b.target.kind) || compareIds(a.target.id, b.target.id));
  const bytes = new TextEncoder().encode(JSON.stringify(["day-planner-v1", userId, localDate, day, settings,
    dependencies.map(({ target, revision }) => [target.kind, target.id, revision]),
    // Keep the v1 fingerprint for previews with confirmed availability.
    ...(outlookStale ? ["outlook_recovery_pending"] : []),
  ]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const contextFingerprint = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
  return { day, clock, localDate, tasks, blocks, events, outlookStale, hasOwnerCalendar: workspace?.ownerId === userId,
    plan, settings, buffer, dependencies, contextFingerprint };
}

function merged(intervals: Interval[]) {
  const result: Interval[] = [];
  for (const { startAt, endAt } of [...intervals].sort((a, b) => a.startAt - b.startAt)) {
    if (startAt >= endAt) continue;
    const last = result.at(-1);
    if (last && last.endAt >= startAt) last.endAt = Math.max(last.endAt, endAt);
    else result.push({ startAt, endAt });
  }
  return result;
}

function subtract(windows: Interval[], occupied: Interval[]) {
  const blocked = merged(occupied);
  const slots: Interval[] = [];
  for (const window of windows) {
    let startAt = window.startAt;
    for (const interval of blocked) {
      if (interval.endAt <= startAt) continue;
      if (interval.startAt >= window.endAt) break;
      if (interval.startAt > startAt) slots.push({ startAt, endAt: interval.startAt });
      startAt = Math.max(startAt, interval.endAt);
    }
    if (startAt < window.endAt) slots.push({ startAt, endAt: window.endAt });
  }
  return slots;
}

const duration = (intervals: Interval[]) => intervals.reduce((total, interval) => total + interval.endAt - interval.startAt, 0);
const priorityOrder = { urgent: 0, high: 1, normal: 2, low: 3, none: 4 };

export function buildSchedule(context: Awaited<ReturnType<typeof planningContext>>, now: number) {
  const { day, clock, localDate, tasks, blocks, events, plan, settings, buffer } = context;
  const firstStart = (Math.floor(now / minuteMs) + 1) * minuteMs;
  const weekday = localWeekday(localDate);
  const toIntervals = (rules: typeof settings.workHours) => rules.filter(rule => rule.weekday === weekday)
    .map(({ startMinute, endMinute }) => ({ startAt: clock.at(localDate, startMinute), endAt: clock.at(localDate, endMinute) }));
  const work = merged(toIntervals(settings.workHours).map(window => ({
    startAt: Math.max(window.startAt, firstStart, day.startAt), endAt: Math.min(window.endAt, day.endAt),
  })));
  const padded = ({ startAt, endAt }: Interval) => ({ startAt: startAt - buffer, endAt: endAt + buffer });
  const fixedReservations = [...toIntervals(settings.breaks), ...events.filter(({ event }) => isBusy(event)).map(({ event }) => padded(event))];
  const reserve = settings.discretionaryMinutes * minuteMs;

  function findPlacement(slots: Interval[], needed: number, deadline: number) {
    const open = duration(slots);
    // Reserving a slot edge can leave more discretionary time after buffers.
    const candidates = slots.flatMap(({ startAt, endAt }) => {
      const lastEnd = Math.min(endAt, deadline);
      return lastEnd - startAt < needed ? [] : [{ startAt, endAt: startAt + needed },
        { startAt: lastEnd - needed, endAt: lastEnd }];
    });
    const chosen = candidates.find(interval => {
      const cushion = padded(interval);
      const consumed = slots.reduce((total, slot) => total + Math.max(0,
        Math.min(cushion.endAt, slot.endAt) - Math.max(cushion.startAt, slot.startAt)), 0);
      return open - consumed >= reserve;
    });
    return { chosen, missedDeadline: !candidates.length && slots.some(slot => slot.endAt - slot.startAt >= needed) };
  }

  function deadlineAt(task: Task) {
    const deadline = task.deadline;
    if (!deadline) return Infinity;
    if (deadline.kind === "instant") return deadline.at;
    return clock.at(addLocalDays(deadline.date, 1), 0);
  }

  const ordered = tasks.map(task => ({ task, deadline: deadlineAt(task) })).sort((a, b) =>
    a.deadline - b.deadline || priorityOrder[a.task.priority] - priorityOrder[b.task.priority] ||
    a.task.rank - b.task.rank || compareIds(a.task.publicId, b.task.publicId));

  function placeTasks(released: ReadonlySet<Block["_id"]>) {
    const scheduledBlocks = blocks.map(block => ({ block, range: { startAt: block.startAt, endAt: block.endAt } }));
    const reservations = [...fixedReservations];
    const focus = new Set(plan?.focusTaskIds ?? []);
    const pendingMoves = new Set(released);
    const mustKeep = new Set<Block["_id"]>();
    const laterMovable = new Set<Block["_id"]>();
    let hasShortfall = false;
    const changes: PlanRevision["changes"] = [];
    const placements: Summary["placements"] = [];
    const unscheduled: Summary["unscheduled"] = [];

    for (const { task, deadline } of ordered) {
      const taskPublicId = task.publicId;
      const estimate = task.estimateMinutes;
      if (task.status === "done" || task.status === "archived" || task.status === "waiting") {
        unscheduled.push({ taskPublicId, reason: "inactive", remainingMinutes: estimate });
        continue;
      }
      if (!Number.isSafeInteger(estimate) || estimate === undefined || estimate < 1) {
        unscheduled.push({ taskPublicId, reason: "missing_estimate" });
        continue;
      }

      const owned = scheduledBlocks.filter(({ block }) => blockTask(block) === task._id);
      const movable = owned.filter(({ block }) => plan && block.planId === plan._id && block.origin !== "manual" &&
        !block.locked && block.startAt >= firstStart && block.startAt >= day.startAt && block.endAt <= day.endAt);
      const replace = movable.length === 1 ? movable[0] : undefined;
      const allottedAt = (excluded?: typeof replace) => duration(merged(owned.filter(ownedBlock => ownedBlock !== excluded)
        .map(({ range }) => ({ startAt: Math.max(day.startAt, range.startAt), endAt: Math.min(day.endAt, range.endAt, deadline) }))));
      const needed = estimate * minuteMs - allottedAt(replace);
      const remaining = Math.max(0, estimate * minuteMs - allottedAt());
      if (needed <= 0) {
        focus.add(task._id);
        continue;
      }

      if (replace && hasShortfall) laterMovable.add(replace.block._id);
      const wasReleased = replace && pendingMoves.delete(replace.block._id);
      const occupied = [...reservations, ...scheduledBlocks.filter(entry =>
        entry !== replace && !pendingMoves.has(entry.block._id)).map(({ range }) => padded(range))];
      const slots = subtract(work, occupied);
      let moveTarget = replace;
      let { chosen, missedDeadline } = findPlacement(slots, needed, deadline);
      // A larger estimate may still fit around a break if the existing block stays.
      if (!chosen && replace && remaining > 0 && remaining < needed && replace.range.endAt <= deadline &&
          slots.some(slot => slot.startAt <= replace.range.startAt && replace.range.endAt <= slot.endAt)) {
        const remainingSlots = subtract(slots, [padded(replace.range)]);
        ({ chosen, missedDeadline } = findPlacement(remainingSlots, remaining, deadline));
        moveTarget = undefined;
      }

      if (!chosen) {
        if (wasReleased) mustKeep.add(replace.block._id);
        if (remaining > 0) hasShortfall = true;
        if (remaining === 0) focus.add(task._id);
        else unscheduled.push({ taskPublicId,
          reason: deadline <= Math.max(firstStart, day.startAt) || missedDeadline ? "deadline" : "capacity",
          remainingMinutes: Math.ceil(remaining / minuteMs),
        });
        continue;
      }

      focus.add(task._id);
      const placement = { ...chosen, localDate, locked: false };
      if (moveTarget) {
        if (moveTarget.range.startAt === chosen.startAt && moveTarget.range.endAt === chosen.endAt) continue;
        changes.push({ kind: "move_block", blockId: moveTarget.block._id, ...placement });
        placements.push({ ...chosen, taskPublicId, action: "move", blockPublicId: moveTarget.block.publicId,
          previousStartAt: moveTarget.block.startAt, previousEndAt: moveTarget.block.endAt });
        moveTarget.range = chosen;
      } else {
        changes.push({ kind: "add_block", taskId: task._id, ...placement });
        placements.push({ ...chosen, taskPublicId, action: "add" });
        reservations.push(padded(chosen));
      }
    }

    changes.push({ kind: "set_focus", taskIds: [...focus] });

    return { changes, placements, unscheduled, scheduledBlocks, reservations, mustKeep, laterMovable };
  }

  // Try the existing reservations first. If a task does not fit, allow later
  // selected tasks to give up their slots, provided each receives a replacement.
  const baseline = placeTasks(new Set());
  let result = baseline;
  const released = baseline.laterMovable;
  while (released.size) {
    const trial = placeTasks(released);
    if (trial.mustKeep.size) {
      for (const id of trial.mustKeep) released.delete(id);
      continue;
    }
    const shortfalls = (rows: Summary["unscheduled"]) => new Map(rows.map(row =>
      [row.taskPublicId, row.remainingMinutes ?? 0]));
    const before = shortfalls(baseline.unscheduled);
    const after = shortfalls(trial.unscheduled);
    for (const { task } of ordered) {
      const previous = before.get(task.publicId) ?? 0;
      const proposed = after.get(task.publicId) ?? 0;
      if (previous === proposed) continue;
      if (proposed < previous) result = trial;
      break;
    }
    break;
  }

  const { changes, placements, unscheduled, reservations, scheduledBlocks } = result;
  const summary: Summary = { placements, unscheduled, ...(context.outlookStale && { outlookMayBeStale: true }) };
  const pending = new Set(plan?.staleTaskPublicIds);
  for (const { taskPublicId } of [...placements, ...unscheduled]) pending.delete(taskPublicId);
  let confirmBefore: number | undefined;
  if (pending.size && context.hasOwnerCalendar && !context.outlookStale) {
    // Verify the final schedule, including the other tasks' proposed moves and additions.
    const occupied = [...reservations, ...scheduledBlocks.map(({ range }) => padded(range))];
    if (duration(subtract(work, occupied)) >= reserve) {
      for (const { task, deadline } of ordered) {
        if (!pending.has(task.publicId) || !task.estimateMinutes) continue;
        const owned = scheduledBlocks.filter(({ block, range }) =>
          blockTask(block) === task._id && range.endAt > now && overlaps(range, day)).map(({ range }) => range);
        const otherBlocks = scheduledBlocks.filter(({ block }) => blockTask(block) !== task._id);
        const available = subtract(work, [...reservations, ...otherBlocks.map(({ range }) => padded(range))]);
        if (duration(merged(owned)) < task.estimateMinutes * minuteMs || !owned.every(block =>
          block.endAt <= deadline && available.some(slot => slot.startAt <= block.startAt && block.endAt <= slot.endAt))) continue;
        (summary.confirmedTaskPublicIds ??= []).push(task.publicId);
        for (const block of owned) confirmBefore = Math.min(confirmBefore ?? Infinity, block.startAt);
      }
    }
  }
  return { changes, summary, confirmBefore };
}
