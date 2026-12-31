import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { autonomyPolicy } from "./autonomyValues";
import { normalizedWindows, preferenceRow, visiblePreferences } from "./calendarStore";
import { calendarError, localWeekday, zonedClock } from "./calendarTime";
import { taskByPublicId } from "./reads";
import { classifyProjectArea } from "./values";

export type AutonomyPolicy = Infer<typeof autonomyPolicy>;

export function visibleAutonomy(row: Doc<"preferences"> | null): AutonomyPolicy {
  return {
    planApplication: row?.autonomyPolicy.planApplication ?? "automatic",
    schedule: row?.autonomyPolicy.schedule ?? [],
    scope: row?.autonomyPolicy.scope ?? { kind: "all" },
    excludedTaskPublicIds: row?.autonomyPolicy.excludedTaskPublicIds ?? [],
    excludedProjectPublicIds: row?.autonomyPolicy.excludedProjectPublicIds ?? [],
  };
}

export async function ownerAutonomy(db: DatabaseReader, workspaceId: Id<"workspaces">) {
  const workspace = await db.get("workspaces", workspaceId);
  if (!workspace) calendarError("WORKSPACE_UNAVAILABLE");
  const row = await preferenceRow(db, workspaceId, workspace.ownerId);
  const { revision, timezone } = visiblePreferences(row);
  return { revision, timezone, policy: visibleAutonomy(row) };
}

function checkedIds(ids: string[]) {
  if (ids.length > 100 || ids.some(id => !id.trim() || id.length > 200) || new Set(ids).size !== ids.length) {
    calendarError("INVALID_ARGUMENT", "Each autonomy list allows up to 100 distinct public IDs");
  }
  return [...ids].sort();
}

export async function normalizeAutonomy(db: DatabaseReader, workspaceId: Id<"workspaces">,
  policy: AutonomyPolicy, previous: AutonomyPolicy): Promise<AutonomyPolicy> {
  const schedule = normalizedWindows(policy.schedule);
  const excludedTaskPublicIds = checkedIds(policy.excludedTaskPublicIds);
  const excludedProjectPublicIds = checkedIds(policy.excludedProjectPublicIds);
  const scope = policy.scope.kind === "projects"
    ? { ...policy.scope, projectPublicIds: checkedIds(policy.scope.projectPublicIds) }
    : policy.scope;
  if (scope.kind === "projects" && scope.projectPublicIds.length === 0) {
    calendarError("INVALID_ARGUMENT", "Select at least one project for this scope");
  }
  const projectIds = new Set([
    ...excludedProjectPublicIds.filter(id => !previous.excludedProjectPublicIds.includes(id)),
    ...(scope.kind === "projects" ? scope.projectPublicIds.filter(id =>
      previous.scope.kind !== "projects" || !previous.scope.projectPublicIds.includes(id)) : []),
  ]);
  const tasks = excludedTaskPublicIds.filter(id => !previous.excludedTaskPublicIds.includes(id));
  const references = await Promise.all([
    ...[...projectIds].map(publicId => db.query("projects").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique()),
    ...tasks.map(id => taskByPublicId(db, workspaceId, id)),
  ]);
  if (references.some(row => !row)) calendarError("INVALID_ARGUMENT", "Select tasks and projects in this workspace");
  return { ...policy, schedule, scope, excludedTaskPublicIds, excludedProjectPublicIds };
}

export async function enforceAutonomy(db: DatabaseReader, workspaceId: Id<"workspaces">,
  tasks: readonly ScopeTarget[],
  now: number, phase: "preview" | "apply" | "review") {
  const { policy, timezone } = await ownerAutonomy(db, workspaceId);
  if (phase === "apply" && policy.planApplication === "review") calendarError("AUTONOMY_APPROVAL_REQUIRED");
  if (phase === "review" && policy.planApplication !== "review") calendarError("AUTONOMY_REVIEW_DISABLED");
  if (phase === "apply" && policy.schedule.length) {
    const clock = zonedClock(timezone);
    const localDate = clock.date(now);
    const weekday = localWeekday(localDate);
    if (!policy.schedule.some(window => window.weekday === weekday &&
      clock.at(localDate, window.startMinute) <= now && now < clock.at(localDate, window.endMinute))) {
      calendarError("AUTONOMY_OUTSIDE_SCHEDULE");
    }
  }

  const inScope = await planningScope(db, workspaceId, policy, tasks);
  if (!tasks.every(inScope)) calendarError("AUTONOMY_OUT_OF_SCOPE");
}

type ScopeTarget = Pick<Doc<"tasks">, "workspaceId" | "publicId" | "projectId">
  | { workspaceId: Id<"workspaces">; projectId: Id<"projects">; publicId?: never };

/** Share the same scope check between Board guidance and the write transaction.
 * Report eligibility for visible cards without disclosing the owner's other excluded IDs. */
export async function planningScope(db: DatabaseReader, workspaceId: Id<"workspaces">, policy: AutonomyPolicy,
  tasks: readonly ScopeTarget[], options: { activeProjectsOnly?: boolean } = {}) {
  const { scope } = policy;
  const projectIds = new Set(tasks.flatMap(task => task.projectId ? [task.projectId] : []));
  const projects = new Map(await Promise.all([...projectIds].map(async id => [id, await db.get("projects", id)] as const)));
  return (task: ScopeTarget) => {
    const project = task.projectId ? projects.get(task.projectId) : null;
    if (task.workspaceId !== workspaceId || (task.projectId && project?.workspaceId !== workspaceId) ||
        (options.activeProjectsOnly && project?.archivedAt !== undefined) ||
        (task.publicId !== undefined && policy.excludedTaskPublicIds.includes(task.publicId)) ||
        (project && policy.excludedProjectPublicIds.includes(project.publicId))) return false;
    if (scope.kind === "projects") return !!project && scope.projectPublicIds.includes(project.publicId);
    return scope.kind === "all" || classifyProjectArea(project?.area) === scope.kind;
  };
}
