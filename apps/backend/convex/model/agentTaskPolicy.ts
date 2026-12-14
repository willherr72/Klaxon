import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { enforceAutonomy } from "./autonomy";

type Task = Doc<"tasks">;
type Deadline = Task["deadline"];

function sameDeadline(before: Deadline, after: Deadline) {
  if (!before || !after) return before === after;
  if (before.kind === "date") return after.kind === "date" && before.date === after.date;
  return after.kind === "instant" && before.at === after.at && before.timezone === after.timezone;
}

function sameTimeline(before: Task["timeline"], after: Task["timeline"]) {
  if (!before || !after) return before === after;
  return before.start === after.start && before.end === after.end && before.milestone === after.milestone
    && before.dependsOn.length === after.dependsOn.length && before.dependsOn.every((id, index) => id === after.dependsOn[index]);
}

/** A planned-date change an agent made through a planning tool; undoing it restores exactly that date. */
export type AgentTaskAllowance = { plannedDate?: boolean; deadline?: boolean };

/** What undoing an agent's own event may restore, by the action that recorded it. */
export function undoAllowance(action: string): AgentTaskAllowance {
  if (action === "planning.setPlannedDate" || action === "planning.carryForward") return { plannedDate: true };
  return action === "deadline.set" ? { deadline: true } : {};
}

export async function checkAgentTaskChange(db: DatabaseReader, before: Task | null, after: Task, now: number,
  forceOrganizationCheck = false, allow: AgentTaskAllowance = {}) {
  const { workspaceId } = after;
  const targets = before && before.projectId !== after.projectId ? [before, after] : [after];
  // Shared domain validation has already produced the actual resulting task.
  // These checks run before the transaction commits, including for undo.
  const previousTags = before?.tags ?? [];
  const nextTags = after.tags ?? [];
  const organizesWork = forceOrganizationCheck ||
    (before?.status ?? "inbox") !== after.status || (before?.priority ?? "none") !== after.priority ||
    (before?.rank ?? 0) !== after.rank || before?.projectId !== after.projectId || before?.laneId !== after.laneId ||
    before?.workstream !== after.workstream || !sameTimeline(before?.timeline, after.timeline) ||
    before?.plannedDate !== after.plannedDate || before?.followUpDate !== after.followUpDate ||
    before?.estimateMinutes !== after.estimateMinutes || !sameDeadline(before?.deadline, after.deadline) ||
    previousTags.length !== nextTags.length || previousTags.some((tag, index) => tag !== nextTags[index]);
  await enforceAutonomy(db, workspaceId, targets, now, organizesWork ? "apply" : "preview");
  if (before && before.plannedDate !== after.plannedDate && !allow.plannedDate) throw new ConvexError("TASK_PLAN_REQUIRED");
  if (before?.deadline && !sameDeadline(before.deadline, after.deadline) && !allow.deadline) throw new ConvexError("TASK_DEADLINE_PROTECTED");
}
