import { getAuthUserId } from "@convex-dev/auth/server";
import { compareValues, ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type DatabaseReader } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { canReadLinearMirror } from "./model/connectionPolicy";
import { addLocalDays, calendarRange, validateInstant, zonedClock } from "./model/calendarTime";
import { remindersInRange, storedOccurrence, triggerAt } from "./model/reminderStore";
import { activeTaskStatuses, earlierPlannedCandidates, readEarlierPlannedPage, plannedCandidates, taskPriorities } from "./model/reads";
import { planReviewTasks, visibleDayPlan } from "./model/scheduling";
import { readUnplannedCommitments, readUpcomingPage, type UpcomingItem } from "./model/upcomingPage";

const groupLimit = 8;
const focusScanLimit = 40;
type Task = Doc<"tasks">;

function summary(task: Task) {
  const { publicId, title, status, priority, revision, projectId, plannedDate, deadline, estimateMinutes,
    followUpDate, waitingPerson, waitingReason, rank, source, repeat } = task;
  // Expose where a task came from without leaking internal IDs. Integration providers are resolved by withSources.
  const origin = source ? { kind: source.kind, ...(source.kind === "legacy" && { label: source.source }) } : undefined;
  return { publicId, title, status, priority, revision, projectId, plannedDate, deadline, estimateMinutes,
    followUpDate, waitingPerson, waitingReason, rank, ...(origin && { origin }),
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
    const [sections, followUps, dayPlan, earlier] = await Promise.all([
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
    ]);
    // Tasks finished from today's plan, for the Today progress summary.
    const completed = await ctx.db.query("tasks").withIndex("by_workspace_status_planned_date", q =>
      q.eq("workspaceId", workspaceId).eq("status", "done").eq("plannedDate", localDate)).take(size);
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

const boardDayLimit = 30;
const boardMaxDays = 7;
const boardStatuses = [...activeTaskStatuses, "done"] as const;
type BoardReference = { provider: "linear" | "github"; label: string; url: string };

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
 * Planned work for consecutive local days, one column per day. Open tasks come first by priority and rank, then
 * work completed from that day's plan. Each column is bounded; `partial` reports more rows than shown.
 */
/** Why an unplanned-for-today task appears in today's column, as the Today page showed it. */
type Carry = "earlier" | "due" | "followUp";

/**
 * Open work that belongs on today without being planned for it: unfinished tasks planned on an earlier day,
 * deadlines due by the end of today (overdue included), and waiting tasks whose follow-up date has arrived.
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
  for (const doc of due.flat(2)) carried.set(doc.publicId, { doc, carry: "due" });
  for (const doc of earlier) if (!carried.has(doc.publicId)) carried.set(doc.publicId, { doc, carry: "earlier" });
  for (const doc of followUps) if (!carried.has(doc.publicId)) carried.set(doc.publicId, { doc, carry: "followUp" });
  return carried;
}

export const board = query({
  args: { workspaceId: v.id("workspaces"), from: v.string(), days: v.number(),
    /** The viewer's today. Its column also lists carried-over, due and follow-up work. */
    today: v.optional(v.object({ localDate: v.string(), timezone: v.string() })) },
  handler: async (ctx, { workspaceId, from, days, today }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    const { role } = await authorize(ctx.db, workspaceId, userId, "read");
    if (!Number.isSafeInteger(days) || days < 1 || days > boardMaxDays) {
      throw new ConvexError({ code: "INVALID_ARGUMENT", field: "days" });
    }
    const dates = Array.from({ length: days }, (_, offset) => addLocalDays(from, offset));
    const todayEnd = today && dates.includes(today.localDate)
      ? calendarRange(today.localDate, 1, zonedClock(today.timezone)).endAt : undefined;
    const linear = new Map<string, Promise<boolean>>();
    const columns = await Promise.all(dates.map(async localDate => {
      const [slices, carried] = await Promise.all([
        Promise.all(boardStatuses.map(status => ctx.db.query("tasks")
          .withIndex("by_workspace_status_planned_rank", q =>
            q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", localDate))
          .take(boardDayLimit + 1))),
        todayEnd !== undefined && localDate === today!.localDate
          ? carriedForToday(ctx.db, workspaceId, localDate, todayEnd) : new Map<string, { doc: Task; carry: Carry }>(),
      ]);
      const planned = slices.slice(0, -1).flat();
      for (const doc of planned) carried.delete(doc.publicId);
      const open = [...planned, ...Array.from(carried.values(), entry => entry.doc)].sort((a, b) =>
        taskPriorities.indexOf(a.priority) - taskPriorities.indexOf(b.priority) || a.rank - b.rank ||
        compareValues(a.publicId, b.publicId));
      const done = slices[slices.length - 1];
      const docs = [...open, ...done];
      const shown = docs.slice(0, boardDayLimit);
      const tasks: (Summary & { reference?: BoardReference; carry?: Carry })[] = shown.map(doc => {
        const carry = carried.get(doc.publicId)?.carry;
        return { ...summary(doc), ...(carry && { carry }) };
      });
      await withSources(ctx.db, shown, tasks);
      await Promise.all(shown.map(async (doc, index) => {
        const reference = await boardReference(ctx.db, doc, role, userId, linear);
        if (reference) tasks[index].reference = reference;
      }));
      return { localDate, tasks, partial: docs.length > boardDayLimit };
    }));
    return { from, columns };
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
