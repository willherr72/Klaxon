import { getAuthUserId } from "@convex-dev/auth/server";
import { compareValues, ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { addLocalDays, calendarRange, validateInstant, zonedClock } from "./model/calendarTime";
import { remindersInRange, storedOccurrence, triggerAt } from "./model/reminderStore";
import { activeTaskStatuses, readEarlierPlannedPage, plannedCandidates, taskPriorities } from "./model/reads";
import { planReviewTasks, visibleDayPlan } from "./model/scheduling";
import { boardColumns, completedForDay, type BoardReference, type Carry } from "./model/boardColumns";
import { readUnplannedCommitments, readUpcomingPage, type UpcomingItem } from "./model/upcomingPage";
import { readNextUp } from "./model/nextUp";

// The date key invalidates the live subscription at local midnight. The server
// owns the day used for ranking, including when a device clock is wrong.
export const nextUp = query({
  args: { workspaceId: v.id("workspaces"), localDate: v.string() },
  handler: async (ctx, { workspaceId }) => {
    const { role, workspace } = await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    return readNextUp(ctx.db, workspaceId, role === "owner" ? { ownerId: workspace.ownerId, sessionLinks: true } : undefined);
  },
});

const groupLimit = 8;
const focusScanLimit = 40;
type Task = Doc<"tasks">;

function summary(task: Task) {
  const { publicId, title, status, priority, revision, projectId, plannedDate, deadline, estimateMinutes,
    followUpDate, waitingPerson, waitingReason, rank, source, repeat, tags } = task;
  // Expose where a task came from without leaking internal IDs. Integration providers are resolved by withSources.
  const origin = source ? { kind: source.kind, ...(source.kind === "legacy" && { label: source.source }) } : undefined;
  return { publicId, title, status, priority, revision, projectId, plannedDate, deadline, estimateMinutes,
    followUpDate, waitingPerson, waitingReason, rank, ...(origin && { origin }), ...(tags?.length && { tags }),
    // Completing a repeating task creates its successor, which cannot be undone from the agenda.
    ...(repeat && { repeats: true as const }) };
}

type Summary = ReturnType<typeof summary> & { originProvider?: string };

/** Attach the provider name to integration-sourced rows, reading each connection once. */
async function withSources(db: DatabaseReader, tasks: Task[], rows: Summary[]) {
  const connections = new Map<string, Promise<string | undefined>>();
  const byPublicId = new Map(tasks.map(task => [task.publicId, task]));
  for (const row of rows) {
    const source = byPublicId.get(row.publicId)?.source;
    if (source?.kind !== "integration") continue;
    const key = source.connectionId;
    if (!connections.has(key)) connections.set(key, db.get("integrationConnections", source.connectionId).then(c => c?.provider));
    const provider = await connections.get(key);
    if (provider) row.originProvider = provider;
  }
}

function section(slices: Task[][], compareIds = (a: string, b: string) => a.localeCompare(b)) {
  const rows = slices.flat().sort((a, b) => taskPriorities.indexOf(a.priority) - taskPriorities.indexOf(b.priority) ||
    a.rank - b.rank || compareIds(a.publicId, b.publicId));
  return { items: rows.slice(0, groupLimit).map(summary), partial: rows.length > groupLimit };
}

async function focusSection(db: DatabaseReader, workspaceId: Task["workspaceId"], ids: Task["_id"][], seen: Task[] = []) {
  const items: ReturnType<typeof summary>[] = [];
  const prefix = [...new Set(ids.slice(0, focusScanLimit))];
  const batchSize = groupLimit + 1;
  for (let offset = 0; offset < prefix.length; offset += batchSize) {
    const tasks = await Promise.all(prefix.slice(offset, offset + batchSize).map(id => db.get("tasks", id)));
    for (const task of tasks) {
      if (!task || task.workspaceId !== workspaceId || task.status === "archived" || task.status === "done") continue;
      if (items.length === groupLimit) return { items, partial: true };
      seen.push(task);
      items.push(summary(task));
    }
  }
  return { items, partial: ids.length > focusScanLimit };
}

export const upcomingPage = query({
  args: { workspaceId: v.id("workspaces"), from: v.string(), timezone: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    await authorize(ctx.db, args.workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    return readUpcomingPage(ctx.db, args);
  },
});

export const unplannedCommitments = query({
  args: { workspaceId: v.id("workspaces"), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    await authorize(ctx.db, args.workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    return readUnplannedCommitments(ctx.db, args);
  },
});

export const upcoming = query({
  args: { workspaceId: v.id("workspaces"), from: v.string(), timezone: v.string() },
  handler: async (ctx, { workspaceId, from, timezone }) => {
    await authorize(ctx.db, workspaceId, requireSessionUser(await getAuthUserId(ctx)), "read");
    const clock = zonedClock(timezone);
    const until = addLocalDays(from, 7);
    const ranges = clock.dateRanges(from, 7);
    const limit = 12;
    const [tasks, reminders, followUps] = await Promise.all([
      Promise.all(activeTaskStatuses.map(async status => {
        const [planned, dates, instants] = await Promise.all([
          ctx.db.query("tasks").withIndex("by_workspace_status_planned_rank", q => q.eq("workspaceId", workspaceId)
            .eq("status", status).gte("plannedDate", from).lt("plannedDate", until)).take(limit + 1),
          ctx.db.query("tasks").withIndex("by_workspace_status_deadline_date", q => q.eq("workspaceId", workspaceId)
            .eq("status", status).gte("deadline.date", from).lt("deadline.date", until)).take(limit + 1),
          Promise.all(ranges.map(({ startAt, endAt }) =>
            ctx.db.query("tasks").withIndex("by_workspace_status_deadline_at", q => q.eq("workspaceId", workspaceId)
              .eq("status", status).gte("deadline.at", startAt).lt("deadline.at", endAt)).take(limit + 1))),
        ]);
        const items: UpcomingItem[] = [];
        for (const { publicId, title, plannedDate } of planned) {
          if (plannedDate) items.push({ kind: "planned", publicId, title, date: plannedDate });
        }
        for (const { publicId, title, deadline } of [...dates, ...instants.flat()]) {
          if (deadline?.kind === "date") items.push({ kind: "deadline", publicId, title, date: deadline.date });
          if (deadline?.kind === "instant") items.push({ kind: "deadline", publicId, title, date: clock.date(deadline.at), at: deadline.at });
        }
        return items;
      })),
      Promise.all(ranges.map(range => remindersInRange(ctx.db, workspaceId, ["pending", "snoozed"], range, limit))),
      ctx.db.query("tasks").withIndex("by_workspace_status_follow_up_date", q => q.eq("workspaceId", workspaceId)
        .eq("status", "waiting").gte("followUpDate", from).lt("followUpDate", until)).take(limit + 1),
    ]);
    const items: (UpcomingItem & { reminder?: Doc<"reminders"> })[] = tasks.flat();
    for (const { publicId, title, followUpDate } of followUps) {
      if (followUpDate) items.push({ kind: "follow_up", publicId, title, date: followUpDate });
    }
    for (const reminder of reminders.flat()) {
      const at = triggerAt(reminder);
      items.push({ kind: "reminder", publicId: reminder.publicId, title: reminder.title, date: clock.date(at), at, reminder });
    }
    items.sort((a, b) => a.date.localeCompare(b.date) || (a.at ?? -Infinity) - (b.at ?? -Infinity) ||
      a.title.localeCompare(b.title) || a.publicId.localeCompare(b.publicId));
    const visible = await Promise.all(items.slice(0, limit).map(async ({ reminder, ...item }) => {
      if (reminder) item.dormant = (await storedOccurrence(ctx.db, reminder)) === null;
      return item;
    }));
    return { from, until, timezone: clock.timezone, items: visible, partial: items.length > limit };
  },
});

export const today = query({
  args: { workspaceId: v.id("workspaces"), localDate: v.string(), timezone: v.string(), asOf: v.number(),
    earlierCursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { workspaceId, localDate, timezone, asOf, earlierCursor }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "read");
    const clock = zonedClock(timezone);
    const { startAt, endAt } = calendarRange(localDate, 1, clock);
    validateInstant(asOf);
    if (asOf < startAt || asOf >= endAt) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "asOf" });
    // Read one extra row per slice so the UI can distinguish an empty queue from a partial overview.
    const size = groupLimit + 1;
    const [sections, followUps, dayPlan, earlier, completed] = await Promise.all([
      Promise.all(activeTaskStatuses.map(async status => {
        const [planned, unplanned, lateDates, lateInstants, dueDates, dueInstants] = await Promise.all([
          plannedCandidates(ctx.db, workspaceId, status, localDate, size),
          plannedCandidates(ctx.db, workspaceId, status, undefined, size),
          ctx.db.query("tasks").withIndex("by_workspace_status_deadline_date", q =>
            q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.date", "").lt("deadline.date", localDate)).take(size),
          ctx.db.query("tasks").withIndex("by_workspace_status_deadline_at", q =>
            q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.at", -8.64e15).lt("deadline.at", asOf)).take(size),
          ctx.db.query("tasks").withIndex("by_workspace_status_deadline_date", q =>
            q.eq("workspaceId", workspaceId).eq("status", status).eq("deadline.date", localDate)).take(size),
          ctx.db.query("tasks").withIndex("by_workspace_status_deadline_at", q =>
            q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.at", asOf).lt("deadline.at", endAt)).take(size),
        ]);
        const firstTimed = dueInstants[0]?.deadline;
        return { planned, unplanned, overdue: [...lateDates, ...lateInstants], dueToday: [...dueDates, ...dueInstants],
          nextDeadlineAt: firstTimed?.kind === "instant" ? firstTimed.at : undefined };
      })),
      ctx.db.query("tasks").withIndex("by_workspace_status_follow_up_date", q =>
        q.eq("workspaceId", workspaceId).eq("status", "waiting").gte("followUpDate", "").lte("followUpDate", localDate)).take(size),
      visibleDayPlan(ctx.db, workspaceId, userId, localDate),
      readEarlierPlannedPage(ctx.db, workspaceId, localDate, groupLimit, workspaceId, earlierCursor),
      completedForDay(ctx.db, workspaceId, localDate, size),
    ]);
    const focusDocs: Task[] = [];
    const [focus, reviewTasks] = await Promise.all([
      focusSection(ctx.db, workspaceId, dayPlan?.focusTaskIds ?? [], focusDocs),
      planReviewTasks(ctx.db, dayPlan),
    ]);
    // Each timed slice starts at its earliest deadline. The visible rows are sorted by priority.
    const nextDeadlineAt = Math.min(...sections.map(s => s.nextDeadlineAt ?? endAt));
    const result = {
      localDate, timezone: clock.timezone, briefing: dayPlan?.briefing, needsReplan: dayPlan?.needsReplan ?? false,
      ...(reviewTasks && { reviewTasks }),
      ...(nextDeadlineAt < endAt && { nextDeadlineAt }),
      focus,
      earlierPlanned: { items: earlier.items.map(summary), partial: earlier.nextCursor !== null, nextCursor: earlier.nextCursor },
      planned: section(sections.map(s => s.planned), compareValues), unplanned: section(sections.map(s => s.unplanned), compareValues),
      overdue: section(sections.map(s => s.overdue)), dueToday: section(sections.map(s => s.dueToday)),
      followUps: section([followUps]),
      completed: section([completed]),
    };
    const read = [...sections.flatMap(s => [...s.planned, ...s.unplanned, ...s.overdue, ...s.dueToday]), ...followUps, ...completed,
      ...earlier.items];
    const rows: Summary[] = [result.focus, result.earlierPlanned, result.planned, result.unplanned, result.overdue,
      result.dueToday, result.followUps, result.completed].flatMap(group => group.items);
    await withSources(ctx.db, [...read, ...focusDocs], rows);
    return result;
  },
});

export const board = query({
  args: { workspaceId: v.id("workspaces"), from: v.string(), days: v.number(),
    /** The viewer's today. Its column also lists carried-over, due and follow-up work. */
    today: v.optional(v.object({ localDate: v.string(), timezone: v.string() })) },
  handler: async (ctx, { workspaceId, from, days, today }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { role } = await authorize(ctx.db, workspaceId, userId, "read");
    const columns = await boardColumns(ctx.db, { workspaceId, role, userId, from, days, today });
    return { from, columns: await Promise.all(columns.map(async ({ localDate, cards, partial }) => {
      const tasks: (Summary & { reference?: BoardReference; carry?: Carry })[] = cards.map(({ doc, carry, reference }) =>
        ({ ...summary(doc), ...(carry && { carry }), ...(reference && { reference }) }));
      await withSources(ctx.db, cards.map(card => card.doc), tasks);
      return { localDate, tasks, partial };
    })) };
  },
});

const countLimit = 99;

/** Bounded badge counts for navigation. A count above the limit is reported as partial. */
export const navCounts = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "read");
    const [inbox, waiting] = await Promise.all((["inbox", "waiting"] as const).map(status =>
      // Tasks that track a discovered pull request are counted on Pull requests, not here.
      ctx.db.query("tasks").withIndex("by_workspace_status_backlog_rank", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).eq("tracksPullRequest", undefined)).take(countLimit + 1)));
    const count = (rows: Task[]) => ({ count: Math.min(rows.length, countLimit), partial: rows.length > countLimit });
    return { inbox: count(inbox), waiting: count(waiting) };
  },
});
