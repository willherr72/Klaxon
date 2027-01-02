import { compareValues } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { ownerAutonomy, planningScope, type AutonomyPolicy } from "./autonomy";
import { addLocalDays, zonedClock } from "./calendarTime";
import { deadlineSource } from "./deadlineSource";
import { taskByPublicId, taskPriorities } from "./reads";
import { t3ThreadUrl } from "./t3Thread";
import { workStatus } from "./workStatus";
import { readTimeline } from "./taskTimeline";

type Task = Doc<"tasks">;
type Clock = ReturnType<typeof zonedClock>;
const slice = 20;
const maxLookups = 32;
const maxRounds = 3;
const displayed = 5;
const statuses = ["ready", "in_progress", "waiting"] as const;
const priority = (task: Pick<Task, "priority">) => taskPriorities.indexOf(task.priority);

// Normally one index range per status. When a list overflows, also sample the
// priority and date indexes so today's work isn't buried by manual board order.
async function candidates(db: DatabaseReader, workspaceId: Id<"workspaces">, today: string, clock: Clock) {
  const through = addLocalDays(today, 2);
  const batches = await Promise.all(statuses.map(async status => {
    const rows = await db.query("tasks").withIndex("by_workspace_status_backlog_rank", q =>
      q.eq("workspaceId", workspaceId).eq("status", status).eq("tracksPullRequest", undefined)).take(slice + 1);
    if (rows.length <= slice) return { rows, partial: false };
    const extra = await Promise.all([
      ...(["urgent", "high"] as const).map(priority => db.query("tasks").withIndex("by_workspace_backlog_priority", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).eq("tracksPullRequest", undefined).eq("priority", priority)).take(6)),
      status === "waiting"
        ? db.query("tasks").withIndex("by_workspace_status_follow_up_date", q =>
          q.eq("workspaceId", workspaceId).eq("status", status).gte("followUpDate", "").lte("followUpDate", today)).take(5)
        : db.query("tasks").withIndex("by_workspace_status_planned_rank", q =>
          q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", today)).take(5),
      db.query("tasks").withIndex("by_workspace_status_deadline_date", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.date", "").lt("deadline.date", through)).take(4),
      db.query("tasks").withIndex("by_workspace_status_deadline_at", q =>
        q.eq("workspaceId", workspaceId).eq("status", status).gte("deadline.at", -8.64e15)
          .lt("deadline.at", clock.at(through, 0))).take(4),
    ]);
    return { rows: rows.concat(extra.flat()), partial: true };
  }));
  const unique = new Map(batches.flatMap(b => b.rows).filter(t => !t.tracksPullRequest).map(t => [t.publicId, t]));
  return { rows: [...unique.values()], partial: batches.some(b => b.partial) };
}

function summary(task: Task) {
  const { publicId, revision, title, priority, status } = task;
  return { publicId, revision, title, priority, status };
}

type Hold = {
  kind: "waiting" | "future" | "dependency" | "schedule";
  reason: string;
  followUpDue: boolean;
  tasks: ReturnType<typeof summary>[];
  count: number;
};

function dueDay(task: Task, clock: Clock) {
  const { deadline } = task;
  if (!deadline) return undefined;
  return deadline.kind === "date" ? deadline.date : clock.date(deadline.at);
}

// Resolve only prerequisites of work that could otherwise start. This keeps
// long waits and future plans from consuming the read budget of today's P1s.
function inspect(task: Task, today: string) {
  const { ambiguous, start, dependsOn } = readTimeline(task);
  const planned = [task.plannedDate, start].filter((d): d is string => !!d).sort().at(-1);
  if (task.status === "waiting") {
    const note = task.waitingReason?.trim();
    return { task, kind: "waiting", reason: note || (task.waitingPerson ? "Waiting for " + task.waitingPerson : "Marked waiting"),
      shared: note } as const;
  }
  if (ambiguous) return { task, kind: "schedule", reason: "Check conflicting timeline dates" } as const;
  if (planned && planned > today) return { task, kind: "future", reason: "Planned for " + planned } as const;
  return { task, dependsOn } as const;
}
type Candidate = ReturnType<typeof inspect>;

async function resolveDependencies(db: DatabaseReader, workspaceId: Id<"workspaces">, policy: AutonomyPolicy,
  batch: { rows: Task[]; partial: boolean }, today: string) {
  const seen = new Set(batch.rows.map(t => t.publicId));
  const completed = new Set<string>();
  const selected: Candidate[] = [];
  let remaining = maxLookups;
  let partial = batch.partial;
  let rows = batch.rows;
  // An open prerequisite may be beyond the board slice. Include it only
  // after checking its own scope and dependencies, just like a sampled task.
  for (let round = 0; rows.length; round++) {
    const inScope = await planningScope(db, workspaceId, policy, rows, { activeProjectsOnly: true });
    const current = rows.filter(inScope).map(t => inspect(t, today));
    selected.push(...current);
    const refs = new Set(current.sort((a, b) => priority(a.task) - priority(b.task))
      .flatMap(item => item.dependsOn ?? []).filter(id => !seen.has(id)));
    if (!refs.size) break;
    if (!remaining || round === maxRounds) return { selected, completed, partial: true };
    const ids = [...refs].slice(0, remaining);
    if (ids.length < refs.size) partial = true;
    remaining -= ids.length;
    ids.forEach(id => seen.add(id));
    const parents = await Promise.all(ids.map(id => taskByPublicId(db, workspaceId, id)));
    rows = [];
    for (const parent of parents) {
      if (parent?.status === "done") completed.add(parent.publicId);
      else if (parent && !parent.tracksPullRequest && statuses.some(status => status === parent.status)) rows.push(parent);
    }
  }
  return { selected, completed, partial };
}

// A blocked P1 can raise the priority of its open prerequisites, including
// indirect ones. A hold always wins and no priority is written back to a task.
function urgentPrerequisites(dependencies: Map<string, string[]>, rows: Task[]) {
  const pending = rows.filter(t => t.priority === "urgent").map(t => t.publicId);
  const needed = new Set<string>();
  while (pending.length) {
    for (const id of dependencies.get(pending.pop()!) ?? []) {
      if (needed.has(id)) continue;
      needed.add(id);
      pending.push(id);
    }
  }
  return needed;
}

/** A prerequisite gets credit only for cards where it is the last recorded
 * obstacle. A matching wait note can group cards but can never release them. */
function rank(selected: Candidate[], completed: Set<string>, today: string, clock: Clock) {
  const tomorrow = addLocalDays(today, 1);
  const rows = selected.map(item => item.task);
  const byId = new Map(rows.map(task => [task.publicId, task]));
  const unlocks = new Map<string, number>();
  const dependencies = new Map<string, string[]>();
  const holds = new Map<string, Hold>();
  const available: Task[] = [];
  let heldCount = 0;
  function hold(task: Task, kind: Hold["kind"], reason: string, shared?: string) {
    const key = JSON.stringify(shared ? [task.projectId, shared] : [task.publicId]);
    const group: Hold = holds.get(key) ?? { kind, reason, tasks: [], count: 0, followUpDue: false };
    group.count++;
    group.followUpDue ||= kind === "waiting" && !!task.followUpDate && task.followUpDate <= today;
    group.tasks.push(summary(task));
    holds.set(key, group);
    heldCount++;
  }

  for (const item of selected) {
    const { task } = item;
    if (item.kind) {
      hold(task, item.kind, item.reason, item.shared);
      continue;
    }
    const blockedBy = item.dependsOn.filter(id => !completed.has(id));
    if (blockedBy.length) {
      dependencies.set(task.publicId, blockedBy);
      const [id] = blockedBy;
      if (blockedBy.length === 1) unlocks.set(id, (unlocks.get(id) ?? 0) + 1);
      const prerequisite = byId.get(id);
      hold(task, "dependency", blockedBy.length > 1 ? blockedBy.length + " prerequisites still unconfirmed"
        : prerequisite ? "Depends on " + prerequisite.title : "Prerequisite completion unconfirmed");
      continue;
    }
    available.push(task);
  }

  const needed = urgentPrerequisites(dependencies, rows);
  const urgent = (t: Task) => t.priority === "urgent" ? 2 : Number(needed.has(t.publicId));
  const ranked = available.map(task => {
    const checkDeadline = deadlineSource(task)?.signals.includes("equals_creation_time") ?? false;
    const due = dueDay(task, clock);
    const atRisk = !checkDeadline && due && due <= tomorrow ? due : undefined;
    const count = unlocks.get(task.publicId) ?? 0;
    const reasons: string[] = [];
    if (task.priority === "urgent") reasons.push("P1");
    else if (needed.has(task.publicId)) reasons.push("Needed for P1");
    if (atRisk) reasons.push(atRisk === today ? "Due today" : atRisk === tomorrow ? "Due tomorrow" : "Overdue since " + atRisk);
    if (count) reasons.push("Unblocks " + count + (count === 1 ? " task" : " tasks"));
    if (task.priority === "high") reasons.push("P2");
    if (task.status === "in_progress") reasons.push("In progress");
    if (task.waitingReason || task.waitingPerson) reasons.push("Check waiting notes");
    if (task.plannedDate) reasons.push(task.plannedDate === today ? "Planned today" : "Planned for " + task.plannedDate);
    if (!reasons.length) reasons.push("Ready");
    if (checkDeadline) reasons.push("Check imported deadline");
    return { task, atRisk, info: { ...summary(task), reasons, due, checkDeadline, unlocks: count,
      neededForP1: needed.has(task.publicId) } };
  });
  ranked.sort((a, b) => urgent(b.task) - urgent(a.task) ||
    Number(!!b.atRisk) - Number(!!a.atRisk) || compareValues(a.atRisk, b.atRisk) ||
    b.info.unlocks - a.info.unlocks || priority(a.task) - priority(b.task) ||
    Number(b.task.status === "in_progress") - Number(a.task.status === "in_progress") ||
    Number(b.task.plannedDate === today) - Number(a.task.plannedDate === today) ||
    Number(!!b.task.plannedDate) - Number(!!a.task.plannedDate) ||
    a.task.rank - b.task.rank || compareValues(a.task.rankTieBreak, b.task.rankTieBreak) ||
    a.task._creationTime - b.task._creationTime || compareValues(a.task.publicId, b.task.publicId));

  const groups = [...holds.values()];
  for (const group of groups) group.tasks.sort((a, b) => priority(a) - priority(b));
  groups.sort((a, b) => Number(b.tasks[0].priority === "urgent") - Number(a.tasks[0].priority === "urgent") ||
    Number(b.followUpDue) - Number(a.followUpDue) || b.count - a.count ||
    Number(a.kind === "future") - Number(b.kind === "future") || priority(a.tasks[0]) - priority(b.tasks[0]));
  return { ranked, heldCount, holds: groups.slice(0, displayed).map(group => ({
    ...group, tasks: group.tasks.slice(0, 8),
  })) };
}

type TrackingAccess = { ownerId: Id<"users">; sessionLinks: boolean; captainQuestions?: boolean };

// A tracked task can fall outside the ranking sample. Check recent links
// separately, and always check every sampled candidate before recommending it.
async function trackedWork(db: DatabaseReader, workspaceId: Id<"workspaces">, { ownerId, sessionLinks, captainQuestions }: TrackingAccess,
  policy: AutonomyPolicy, selected: Task[]) {
  const links = await db.query("externalLinks").withIndex("by_workspace_tracker_updated", q =>
    q.eq("workspaceId", workspaceId).eq("t3Tracking.ownerId", ownerId).eq("t3Tracking.paused", undefined)).order("desc").take(33);
  const partial = links.length > 32;
  const byTask = new Map(links.map(link => [link.taskId, link]));
  const tasks = new Map(selected.map(task => [task._id, task]));
  const missing = await Promise.all(links.filter(link => !tasks.has(link.taskId)).map(link => db.get("tasks", link.taskId)));
  const extra = missing.filter((task): task is Task => !!task && task.workspaceId === workspaceId &&
    !task.tracksPullRequest && task.status !== "done" && task.status !== "archived");
  if (extra.length) {
    const inScope = await planningScope(db, workspaceId, policy, extra, { activeProjectsOnly: true });
    for (const task of extra.filter(inScope)) tasks.set(task._id, task);
  }
  if (partial) {
    await Promise.all(selected.map(async task => {
      if (byTask.has(task._id)) return;
      const link = await db.query("externalLinks").withIndex("by_workspace_tracker_task", q =>
        q.eq("workspaceId", workspaceId).eq("taskId", task._id).eq("t3Tracking.ownerId", ownerId)).first();
      if (link) byTask.set(task._id, link);
    }));
  }
  const assignments = [...tasks.values()].flatMap(task => {
    const link = byTask.get(task._id);
    if (!link?.t3Tracking || link.removedAt !== undefined) return [];
    return [{ task: summary(task), link }];
  }).sort((a, b) => priority(a.task) - priority(b.task));
  if (sessionLinks) {
    // The live app subscribes to each snapshot separately. A change of
    // status cannot affect whether this task is already assigned.
    const tracked = assignments.map(({ task, link }) => ({
      ...task, link: { publicId: link.publicId, revision: link.revision },
      sessionUrl: t3ThreadUrl(link.canonicalUrl ?? ""),
    }));
    return { tracked, partial };
  }
  // One-shot planning reads include snapshots, never session identifiers.
  const tracked = await Promise.all(assignments.map(async ({ task, link }) =>
    ({ ...task, work: await workStatus(db, link._id, captainQuestions) })));
  const attention = (state: string | undefined) => Number(state === "needs_input" || state === "failed" || state === "stopped");
  tracked.sort((a, b) => attention(b.work.state) - attention(a.work.state));
  return { tracked, partial };
}

export async function readNextUp(db: DatabaseReader, workspaceId: Id<"workspaces">, access?: TrackingAccess) {
  const { timezone, policy } = await ownerAutonomy(db, workspaceId);
  const clock = zonedClock(timezone);
  const localDate = clock.date(Date.now());
  const batch = await candidates(db, workspaceId, localDate, clock);
  const { selected, completed, partial } = await resolveDependencies(db, workspaceId, policy, batch, localDate);
  // Keep dependencies and explicit waits intact. Tracked work is a separate
  // list, never a recommendation to start a second run, even after a timeout.
  const { ranked: candidatesByRank, heldCount, holds } = rank(selected, completed, localDate, clock);
  const tracking = access ? await trackedWork(db, workspaceId, access, policy, selected.map(item => item.task))
    : { tracked: [], partial: false };
  const { tracked } = tracking;
  const assigned = new Set(tracked.map(t => t.publicId));
  const ranked = candidatesByRank.filter(({ task }) => !assigned.has(task.publicId));
  const recommendations = await Promise.all(ranked.slice(0, displayed).map(async ({ task, info }) => {
    const step = await db.query("taskSteps").withIndex("by_workspace_task_completion_rank", q =>
      q.eq("workspaceId", workspaceId).eq("taskId", task._id).eq("completed", false)).first();
    return { ...info, ...(step && { nextStep: { title: step.title, publicId: step.publicId, revision: step.revision } }) };
  }));
  return { timezone, localDate, partial: partial || tracking.partial, eligibleCount: ranked.length, heldCount, recommendations, holds, tracked };
}

// A large unrelated backlog must not hide a project's P1s. Bound the read
// per priority, then use the exact same holds and tie breakers as Next up.
async function projectQueue(db: DatabaseReader, workspaceId: Id<"workspaces">, projectId: Id<"projects">) {
  const batches = await Promise.all(taskPriorities.map(priority =>
    db.query("tasks").withIndex("by_project_queue", q => q.eq("workspaceId", workspaceId)
      .eq("projectId", projectId).eq("status", "ready").eq("priority", priority)).take(slice + 1)));
  const rows = batches.flatMap(batch => batch.slice(0, slice)).filter(t => !t.tracksPullRequest);
  return { rows, partial: batches.some(batch => batch.length > slice) };
}

// After a claim, recheck only the reserved task and its prerequisites. A new
// P1 competes for the next slot and cannot replace an existing reservation.
export async function assignmentCandidates(db: DatabaseReader, workspaceId: Id<"workspaces">,
  projectId: Id<"projects">, policy: AutonomyPolicy, today: string, clock: Clock, reserved?: Task) {
  const batch = reserved ? { rows: [reserved], partial: false } : await projectQueue(db, workspaceId, projectId);
  const resolved = await resolveDependencies(db, workspaceId, policy, batch, today);
  const result = rank(resolved.selected, resolved.completed, today, clock);
  const ranked = result.ranked.filter(({ task }) => (!reserved || task._id === reserved._id) &&
    task.status === "ready" && task.projectId === projectId && !task.tracksPullRequest &&
    task.tags?.some(tag => tag.toLowerCase() === "t3"));
  return { ranked, partial: resolved.partial };
}
