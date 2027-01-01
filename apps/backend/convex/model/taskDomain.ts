import type { DataModelFromSchemaDefinition, GenericDatabaseWriter } from "convex/server";
import { ConvexError, type GenericId } from "convex/values";
import type schema from "../schema";
import { addLocalDays, zonedClock } from "./calendarTime";
import { ownerAutonomy } from "./autonomy";
import { taskByPublicId } from "./reads";
import { markTaskPlansStale } from "./scheduling";
import type { TaskDomainCommand } from "./taskDomainCommands";
import { followTaskReminders, type ReminderScheduler } from "./taskReminders";
import { queueLinearStatusPush, type PushScheduler } from "./linearStatusQueue";
import { isTimelineTag, schedule, type TaskTimeline } from "./taskTimeline";
import { clearObservation } from "./workStatus";
import { adoptTags } from "./taskTags";
import { classifyProjectArea, validWorkstreams } from "./values";

export { taskDomainCommand, type TaskDomainCommand } from "./taskDomainCommands";

type Model = DataModelFromSchemaDefinition<typeof schema>;
type Writer = GenericDatabaseWriter<Model>;
type WorkspaceId = GenericId<"workspaces">;
type EntityTable = "tasks" | "projects" | "taskSteps";
type Task = Model["tasks"]["document"];
type Project = Model["projects"]["document"];
type Step = Model["taskSteps"]["document"];
type TaskPatch = Extract<TaskDomainCommand, { kind: "task.update" }>["patch"];
type ProjectPatch = Extract<TaskDomainCommand, { kind: "project.update" }>["patch"];
type StepPatch = Extract<TaskDomainCommand, { kind: "step.update" }>["patch"];

export type TaskDomainResult = {
  target:
    | { kind: "task"; id: GenericId<"tasks"> }
    | { kind: "project"; id: GenericId<"projects"> }
    | { kind: "task_step"; id: GenericId<"taskSteps"> };
  targetPublicId: string;
  revision: number;
  createdSuccessor?: Task;
};

function invalid(field: string) {
  throw new ConvexError({ code: "INVALID_ARGUMENT", field });
}

function unavailable(): never {
  throw new ConvexError({ code: "NOT_FOUND" });
}

function invalidState(): never {
  throw new ConvexError({ code: "INVALID_STATE" });
}

export function checkPublicId(publicId: string) {
  if (!publicId || publicId.length > 128 || /[\s\x00-\x1f\x7f]/u.test(publicId)) invalid("publicId");
}

export function requiredText(value: string, field: string, max: number) {
  const trimmed = value.trim();
  if (!trimmed || value.length > max) invalid(field);
  return trimmed;
}

function boundedText(value: string, field: string, max: number) {
  if (value.length > max) invalid(field);
  return value;
}

function checkedRank(rank: number) {
  if (!Number.isFinite(rank) || Math.abs(rank) > Number.MAX_SAFE_INTEGER) invalid("rank");
  return rank;
}

export function checkedDate(value: string, field: string) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00.000Z`) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalid(field);
  return value;
}

export function checkedTimeline(value: TaskTimeline, publicId: string) {
  const { start, end, dependsOn } = value;
  if (start !== undefined) checkedDate(start, "timeline.start");
  if (end !== undefined && end !== "due") {
    checkedDate(end, "timeline.end");
    if (start && start > end) invalid("timeline.end");
  }
  if (dependsOn.length > 100 || new Set(dependsOn).size !== dependsOn.length || dependsOn.includes(publicId)) {
    invalid("timeline.dependsOn");
  }
  dependsOn.forEach(checkPublicId);
  return schedule(value);
}

function checkedDeadline(value: NonNullable<Task["deadline"]>) {
  if (value.kind === "date") {
    checkedDate(value.date, "deadline.date");
  } else {
    if (!Number.isSafeInteger(value.at) || Math.abs(value.at) > 8.64e15) invalid("deadline.at");
    if (value.timezone !== undefined) {
      if (!value.timezone || value.timezone.length > 128 || /^[+-]/.test(value.timezone)) {
        invalid("deadline.timezone");
      }
      try {
        new Intl.DateTimeFormat("en", { timeZone: value.timezone });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        invalid("deadline.timezone");
      }
    }
  }
  return value;
}

function checkedEstimate(minutes: number) {
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 525_600) invalid("estimateMinutes");
  return minutes;
}

export function checkedTags(tags: string[]) {
  if (tags.length > 32) invalid("tags");
  return tags.map(tag => requiredText(tag, "tags", 128));
}

function clearable<T>(value: T | null, check: (value: T) => T) {
  return value === null ? undefined : check(value);
}

export function checkRevision(currentRevision: number, expectedRevision: number) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) invalid("expectedRevision");
  if (currentRevision !== expectedRevision) throw new ConvexError({ code: "REVISION_CONFLICT", currentRevision });
  if (currentRevision === Number.MAX_SAFE_INTEGER) invalidState();
}

const find = {
  tasks: taskByPublicId,
  projects: (db: Writer, workspaceId: WorkspaceId, publicId: string) =>
    db.query("projects").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique(),
  taskSteps: (db: Writer, workspaceId: WorkspaceId, publicId: string) =>
    db.query("taskSteps").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique(),
};

async function newFields(db: Writer, table: EntityTable, workspaceId: WorkspaceId, publicId: string, now: number) {
  if (await find[table](db, workspaceId, publicId)) throw new ConvexError({ code: "ALREADY_EXISTS" });
  return { workspaceId, publicId, createdAt: now, updatedAt: now, revision: 1 };
}

async function existing<T extends { revision: number }>(lookup: Promise<T | null>, expectedRevision: number) {
  const row = await lookup;
  if (!row) unavailable();
  checkRevision(row.revision, expectedRevision);
  return row;
}

async function requireWorkspaceRef(row: Promise<{ workspaceId: WorkspaceId } | null>, workspaceId: WorkspaceId) {
  if ((await row)?.workspaceId !== workspaceId) unavailable();
}

async function taskFields(db: Writer, workspaceId: WorkspaceId, fields: TaskPatch, publicId: string, current?: Task, undo = false, recurring = false) {
  const patch: Partial<Pick<Task, keyof TaskPatch>> = {};
  if (fields.title !== undefined) patch.title = requiredText(fields.title, "title", 512);
  if (fields.status !== undefined) {
    if (fields.status === "archived") invalid("status");
    patch.status = fields.status;
  }
  if (fields.priority !== undefined) patch.priority = fields.priority;
  if (fields.rank !== undefined) patch.rank = checkedRank(fields.rank);
  if (fields.description !== undefined) {
    patch.description = clearable(fields.description, value => boundedText(value, "description", 32_768));
  }
  if (fields.plannedDate !== undefined) {
    patch.plannedDate = clearable(fields.plannedDate, value => checkedDate(value, "plannedDate"));
  }
  if (fields.repeat !== undefined) {
    patch.repeat = fields.repeat ?? undefined;
    if (patch.repeat !== current?.repeat) {
      if (current?.repeatSuccessorPublicId) invalidState();
      const status = current?.status ?? fields.status;
      if (current?.source?.kind === "integration" || (!undo && (status === "done" || status === "archived"))) {
        invalidState();
      }
    }
  }
  const repeat = fields.repeat === undefined ? current?.repeat : fields.repeat;
  const plannedDate = fields.plannedDate === undefined ? current?.plannedDate : fields.plannedDate;
  if (repeat && (!plannedDate || plannedDate.startsWith("0000-"))) invalid("plannedDate");
  if (fields.deadline !== undefined) patch.deadline = clearable(fields.deadline, checkedDeadline);
  if (fields.estimateMinutes !== undefined) patch.estimateMinutes = clearable(fields.estimateMinutes, checkedEstimate);
  if (fields.tags !== undefined) {
    patch.tags = fields.tags === null ? undefined : await adoptTags(db, workspaceId, checkedTags(fields.tags), Date.now());
  }
  if (fields.timeline !== undefined) {
    patch.timeline = fields.timeline === null ? undefined : checkedTimeline(fields.timeline, publicId);
    const tags = fields.tags === undefined ? current?.tags : patch.tags;
    if (!undo && tags?.some(isTimelineTag)) {
      const kept = tags.filter(tag => !isTimelineTag(tag));
      patch.tags = kept.length ? kept : undefined;
    }
  }
  if (fields.waitingReason !== undefined) {
    patch.waitingReason = clearable(fields.waitingReason, value => boundedText(value, "waitingReason", 2_048));
  }
  if (fields.waitingPerson !== undefined) {
    patch.waitingPerson = clearable(fields.waitingPerson, value => boundedText(value, "waitingPerson", 512));
  }
  if (fields.followUpDate !== undefined) {
    patch.followUpDate = clearable(fields.followUpDate, value => checkedDate(value, "followUpDate"));
  }
  const projectId = fields.projectId === undefined ? current?.projectId : fields.projectId ?? undefined;
  if (fields.projectId !== undefined || fields.workstream !== undefined) {
    const project = projectId ? await db.get("projects", projectId) : null;
    if (projectId && project?.workspaceId !== workspaceId) unavailable();
    if (fields.projectId !== undefined) patch.projectId = projectId;
    if (fields.workstream !== undefined && project?.archivedAt !== undefined && !undo && !recurring) invalidState();
    if (fields.workstream != null) {
      if (!project?.workstreams?.includes(fields.workstream)) invalid("workstream");
      patch.workstream = fields.workstream;
    } else if (fields.workstream === null || (current?.workstream && projectId !== current.projectId)) {
      patch.workstream = undefined;
    }
  }
  if (fields.laneId !== undefined) {
    patch.laneId = fields.laneId ?? undefined;
  }
  if (fields.projectId !== undefined || fields.laneId !== undefined) {
    const laneId = fields.laneId === undefined ? current?.laneId : fields.laneId;
    if (laneId) await requireLane(db, workspaceId, laneId, projectId);
  }
  return patch;
}

async function requireLane(db: Writer, workspaceId: WorkspaceId, laneId: GenericId<"lanes">,
  projectId?: GenericId<"projects">) {
  const lane = await db.get("lanes", laneId);
  if (!lane || lane.workspaceId !== workspaceId) unavailable();
  if (lane.projectId !== undefined && lane.projectId !== projectId) invalid("laneId");
}

async function projectFields(db: Writer, workspaceId: WorkspaceId, fields: ProjectPatch, project?: Project) {
  const patch: Partial<Pick<Project, keyof ProjectPatch>> = {};
  if (fields.name !== undefined) patch.name = requiredText(fields.name, "name", 512);
  if (fields.rank !== undefined) patch.rank = checkedRank(fields.rank);
  if (fields.area !== undefined) patch.area = clearable(fields.area, value => boundedText(value, "area", 512));
  if (fields.workstreams !== undefined) {
    if (project?.archivedAt !== undefined) invalidState();
    const names = fields.workstreams.map(name => name.trim().replace(/\s+/g, " "));
    if (!validWorkstreams(names)) invalid("workstreams");
    // Include finished and archived tasks, even beyond the pages visible in Projects.
    if (project) for (const name of project.workstreams ?? []) {
      if (names.includes(name)) continue;
      const assigned = await db.query("tasks").withIndex("by_workspace_project_workstream", q =>
        q.eq("workspaceId", workspaceId).eq("projectId", project._id).eq("workstream", name)).first();
      if (assigned) throw new ConvexError({ code: "WORKSTREAM_IN_USE" });
    }
    patch.workstreams = names;
  }
  if (fields.board !== undefined) {
    if (fields.board !== null) {
      const { laneIds } = fields.board;
      if (laneIds.length > 64 || new Set(laneIds).size !== laneIds.length) invalid("board.laneIds");
      await Promise.all(laneIds.map(id => requireLane(db, workspaceId, id, project?._id)));
    }
    patch.board = fields.board ?? undefined;
  }
  return patch;
}

function stepFields(fields: StepPatch) {
  const patch: Partial<Pick<Step, keyof StepPatch>> = {};
  if (fields.title !== undefined) patch.title = requiredText(fields.title, "title", 512);
  if (fields.rank !== undefined) patch.rank = checkedRank(fields.rank);
  if (fields.completed !== undefined) patch.completed = fields.completed;
  return patch;
}

async function nextStepRank(db: Writer, workspaceId: WorkspaceId, taskId: GenericId<"tasks">) {
  const last = await db.query("taskSteps").withIndex("by_workspace_task_rank", q =>
    q.eq("workspaceId", workspaceId).eq("taskId", taskId)).order("desc").first();
  return last ? checkedRank(last.rank + 1) : 0;
}

function checkPatch(patch: object) {
  if (Object.keys(patch).length === 0) invalid("patch");
}

async function createTask(db: Writer, workspaceId: WorkspaceId, now: number,
  { publicId, title, ...details }: Extract<TaskDomainCommand, { kind: "task.create" }>, recurring = false) {
  const core = await newFields(db, "tasks", workspaceId, publicId, now);
  const fields = await taskFields(db, workspaceId, details, publicId, undefined, false, recurring);
  const status = fields.status ?? "inbox";
  const id = await db.insert("tasks", {
    ...core, ...fields, status, title: requiredText(title, "title", 512),
    priority: fields.priority ?? "none", rank: fields.rank ?? 0,
    completedAt: status === "done" ? now : undefined,
  });
  if (status !== "done" && (fields.plannedDate !== undefined || fields.deadline !== undefined)) {
    // Existing blocks and focus lists cannot reference this newly allocated row.
    await markTaskPlansStale(db, { publicId, workspaceId }, fields, now);
  }
  return { target: { kind: "task" as const, id }, targetPublicId: publicId, revision: core.revision };
}

async function createRepeatSuccessor(db: Writer, task: Task, now: number) {
  if (!task.repeat || task.repeatSuccessorPublicId) return;
  if (!task.plannedDate || task.source?.kind === "integration") invalidState();
  const plannedDate = addLocalDays(task.plannedDate, task.repeat === "daily" ? 1 : 7);
  const { title, description, priority, rank, tags, projectId, laneId, workstream, estimateMinutes, repeat } = task;
  const { target } = await createTask(db, task.workspaceId, now, { kind: "task.create",
    publicId: crypto.randomUUID(), status: "ready", title, description, priority, rank, tags: tags?.filter(tag => !isTimelineTag(tag)),
    projectId, laneId, workstream, estimateMinutes, plannedDate, repeat }, true);
  return (await db.get("tasks", target.id))!;
}

// Run inside the caller's authorized mutation so checks and ledger writes share its transaction.
export async function applyTaskDomainCommand(
  db: Writer, workspaceId: WorkspaceId, command: TaskDomainCommand,
  options?: { undo?: boolean; reviewedPlanId?: GenericId<"dayPlans">; scheduler?: ReminderScheduler; fromLinear?: boolean;
    linearScheduler?: PushScheduler },
): Promise<TaskDomainResult> {
  const { publicId } = command;
  checkPublicId(publicId);
  const now = Date.now();

  switch (command.kind) {
    case "task.create": return createTask(db, workspaceId, now, command);
    case "task.update":
    case "task.archive":
    case "task.reopen":
    case "task.restore": {
      const task = await existing(find.tasks(db, workspaceId, publicId), command.expectedRevision);
      let patch: Partial<Task>;
      let createdSuccessor: Task | undefined;
      if (command.kind === "task.update") {
        patch = await taskFields(db, workspaceId, command.patch, publicId, task, options?.undo);
        checkPatch(patch);
        if (patch.status !== undefined && patch.status !== task.status) {
          if (task.status === "archived") invalidState();
          patch.completedAt = patch.status === "done" ? now : undefined;
          patch.backlogCompletedOn = undefined;
          if (patch.status === "done" && !options?.undo) {
            // Keep the actual plan for reopening and repeats. A Linear sync can arrive days after completion.
            const inBacklog = !task.tracksPullRequest && (task.status === "inbox" || task.status === "waiting");
            const plannedDate = "plannedDate" in patch ? patch.plannedDate : task.plannedDate;
            if (!options?.fromLinear && (inBacklog || plannedDate)) {
              const { timezone } = await ownerAutonomy(db, workspaceId);
              const today = zonedClock(timezone).date(now);
              // A carried card stays in Today's Done list instead of jumping back to its original plan.
              if (inBacklog || (plannedDate && plannedDate < today)) patch.backlogCompletedOn = today;
            }
            createdSuccessor = await createRepeatSuccessor(db, { ...task, ...patch }, now);
            if (createdSuccessor) patch.repeatSuccessorPublicId = createdSuccessor.publicId;
          }
        }
        // An explicit later move of a completed card takes precedence over its automatic placement.
        if (task.backlogCompletedOn && "plannedDate" in patch && patch.plannedDate !== task.plannedDate) {
          patch.backlogCompletedOn = undefined;
        }
        if ((patch.rank !== undefined && patch.rank !== task.rank) ||
            ("laneId" in patch && patch.laneId !== task.laneId)) {
          patch.rankTieBreak = undefined;
        }
      } else if (command.kind === "task.archive") {
        if (task.status === "archived") invalidState();
        patch = { status: "archived", archivedAt: now, archivedFromStatus: task.status };
      } else if (command.kind === "task.reopen") {
        if (task.status !== "done") invalidState();
        patch = { status: "ready", completedAt: undefined, backlogCompletedOn: undefined };
      } else {
        if (task.status !== "archived") invalidState();
        patch = {
          // Older archived rows have only their completion metadata to infer a status from.
          status: task.archivedFromStatus ?? (task.completedAt === undefined ? "ready" : "done"),
          archivedAt: undefined,
          archivedFromStatus: undefined,
        };
      }
      const revision = task.revision + 1;
      await db.patch("tasks", task._id, { ...patch, updatedAt: now, revision });
      // Keep closed tasks out of the live tracking list without losing
      // the last confirmed run. Reopen resumes manual tracking only, since
      // the automatic thread can already be working on a different task.
      const closed = (status: Task["status"]) => status === "done" || status === "archived";
      if (patch.status && closed(task.status) !== closed(patch.status)) {
        const link = await db.query("externalLinks").withIndex("by_workspace_tracker_task", q =>
          q.eq("workspaceId", workspaceId).eq("taskId", task._id).gt("t3Tracking.ownerId", undefined)).first();
        if (link?.t3Tracking) {
          const handedBack = link.t3Tracking.assignment?.finished === false;
          if (handedBack) await clearObservation(db, link._id);
          await db.patch("externalLinks", link._id, {
            t3Tracking: handedBack ? undefined : { ...link.t3Tracking, paused: closed(patch.status) ? true : undefined },
            revision: link.revision + 1, updatedAt: now,
          });
        }
      }
      await markTaskPlansStale(db, task, patch, now, options?.reviewedPlanId);
      await followTaskReminders(db, task, { ...task, ...patch, updatedAt: now, revision }, now, options?.scheduler, createdSuccessor);
      // Archive and restore are local, including undo. The mirrored issue may have moved on while archived.
      if ((command.kind === "task.update" || command.kind === "task.reopen") &&
          patch.status !== undefined && patch.status !== task.status && !options?.fromLinear) {
        await queueLinearStatusPush(db, options?.linearScheduler ?? options?.scheduler?.scheduler, task, patch.status, now);
      }
      return { target: { kind: "task", id: task._id }, targetPublicId: publicId, revision,
        ...(createdSuccessor && { createdSuccessor }) };
    }
    case "project.create": {
      const { name, ...details } = command;
      const core = await newFields(db, "projects", workspaceId, publicId, now);
      const fields = await projectFields(db, workspaceId, details);
      const id = await db.insert("projects", { ...core, ...fields, name: requiredText(name, "name", 512),
        rank: fields.rank ?? 0, areaBucket: classifyProjectArea(fields.area) });
      return { target: { kind: "project", id }, targetPublicId: publicId, revision: core.revision };
    }
    case "project.update":
    case "project.archive":
    case "project.restore": {
      const project = await existing(find.projects(db, workspaceId, publicId), command.expectedRevision);
      let patch: Partial<Project>;
      if (command.kind === "project.update") {
        patch = await projectFields(db, workspaceId, command.patch, project);
        checkPatch(patch);
      } else {
        if ((project.archivedAt !== undefined) === (command.kind === "project.archive")) invalidState();
        patch = { archivedAt: command.kind === "project.archive" ? now : undefined };
      }
      const revision = project.revision + 1;
      const areaBucket = classifyProjectArea("area" in patch ? patch.area : project.area);
      await db.patch("projects", project._id, { ...patch, areaBucket, updatedAt: now, revision });
      return { target: { kind: "project", id: project._id }, targetPublicId: publicId, revision };
    }
    case "step.create": {
      const { title, taskId, ...details } = command;
      const core = await newFields(db, "taskSteps", workspaceId, publicId, now);
      if (await db.query("retiredStepIds").withIndex("by_workspace_public_id", q =>
        q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique()) {
        throw new ConvexError({ code: "ALREADY_EXISTS" });
      }
      await requireWorkspaceRef(db.get("tasks", taskId), workspaceId);
      const fields = stepFields(details);
      const completed = fields.completed ?? false;
      const rank = fields.rank ?? await nextStepRank(db, workspaceId, taskId);
      const id = await db.insert("taskSteps", {
        ...core, taskId, title: requiredText(title, "title", 512), rank, completed,
        completedAt: completed ? now : undefined,
      });
      return { target: { kind: "task_step", id }, targetPublicId: publicId, revision: core.revision };
    }
    case "step.update":
    case "step.delete": {
      const step = await existing(find.taskSteps(db, workspaceId, publicId), command.expectedRevision);
      await requireWorkspaceRef(db.get("tasks", step.taskId), workspaceId);
      const revision = step.revision + 1;
      if (command.kind === "step.delete") {
        await db.insert("retiredStepIds", { workspaceId, publicId, deletedAt: now });
        await db.delete("taskSteps", step._id);
      } else {
        const patch: Partial<Step> = stepFields(command.patch);
        checkPatch(patch);
        if (patch.completed !== undefined && patch.completed !== step.completed) {
          patch.completedAt = patch.completed ? now : undefined;
        }
        await db.patch("taskSteps", step._id, { ...patch, updatedAt: now, revision });
      }
      return { target: { kind: "task_step", id: step._id }, targetPublicId: publicId, revision };
    }
  }
}
