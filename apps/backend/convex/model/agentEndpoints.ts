import { agentBoardEndpoints } from "./agentBoard";
import { deadlineProposalEndpoints } from "./deadlineProposals";
import { agentReferenceEndpoints } from "./agentReferences";
import { agentHistoryEndpoints } from "./agentHistory";
import { agentReminderEndpoints } from "./agentReminders";
import { agentNoteEndpoints } from "./agentNotes";
import { agentLifecycleEndpoints } from "./agentLifecycle";
import { applyAgentPlanArgs, previewAgentPlanArgs } from "./agentPlans";
import { taskActionEndpoints } from "./agentTaskActions";
import type { GenericValidator } from "convex/values";
import type { AgentScope } from "./agentScopes";
import { earlierPlannedArgs, planningContextArgs } from "./agentPlanningContext";
import { v } from "convex/values";
import { createAgentTaskArgs, getAgentTaskArgs, listAgentTaskArgs, updateAgentTaskArgs } from "./agentTasks";

export type AgentEndpoint = {
  name: string;
  path: string;
  handler: string;
  command?: string;
  kind: "query" | "mutation";
  scope: AgentScope;
  schema: GenericValidator;
  description: string;
};

export const agentEndpoints = [
  { name: "list_tasks", path: "tasks/list", handler: "agentTasks:list", kind: "query", schema: listAgentTaskArgs, scope: "tasks:read",
    description: "List tasks by status, project, planned date, or deadline. Use nextCursor for the next page." },
  { name: "get_task", path: "tasks/get", handler: "agentTasks:get", kind: "query", schema: getAgentTaskArgs, scope: "tasks:read",
    description: "Get a task's details and current revision by public ID." },
  { name: "create_task", path: "tasks/create", handler: "agentTasks:create", kind: "mutation", schema: createAgentTaskArgs, scope: "tasks:write",
    description: "Create one task with a public ID, a UUID operation ID, and a reason. Retry with the same operation ID and arguments. " +
      "Tag it with names from list_tags; a new name joins the owner's tag list." },
  { name: "update_task", path: "tasks/update", handler: "agentTasks:update", kind: "mutation", schema: updateAgentTaskArgs, scope: "tasks:write",
    description: "Update one task using its expected revision, a UUID operation ID, a reason, and a patch. " +
      "A tags patch replaces the task's tags; use names from list_tags, and a new name joins the owner's tag list." },
  { name: "list_tags", path: "tags/list", handler: "agentTasks:listTags", kind: "query", schema: v.object({}), scope: "tasks:read",
    description: "List the owner's task tags (such as code or hw) with their colors, in the owner's order. " +
      "Tasks carry these names in their tags field." },
  { name: "get_planning_context", path: "planning/context", handler: "agentPlanningContext:get", kind: "query", schema: planningContextArgs, scope: "planning:read",
    description: "Read one local day's planning context in an IANA time zone. Check partial flags and outlookMayBeStale before treating a time slot as available. Use list_earlier_planned_tasks to page through all unfinished tasks planned before this day." },
  { name: "list_earlier_planned_tasks", path: "planning/earlier-tasks", handler: "agentPlanningContext:earlierTasks", kind: "query", schema: earlierPlannedArgs, scope: "planning:read",
    description: "List unfinished tasks planned before a local date, oldest planned date first. Use nextCursor for the next page." },
  { name: "preview_plan", path: "planning/preview", handler: "agentPlans:preview", kind: "mutation", scope: "planning:preview",
    schema: previewAgentPlanArgs, description: "Propose a day plan for selected tasks and review its placements, focus and unscheduled work." },
  { name: "apply_plan", path: "planning/apply", handler: "agentPlans:apply", kind: "mutation", scope: "planning:apply",
    schema: applyAgentPlanArgs, description: "Apply your unexpired preview at its exact revision when the workspace policy allows automatic application." },
  ...agentBoardEndpoints, ...deadlineProposalEndpoints, ...taskActionEndpoints, ...agentHistoryEndpoints, ...agentReminderEndpoints, ...agentLifecycleEndpoints, ...agentReferenceEndpoints,
  ...agentNoteEndpoints,
] as const satisfies readonly AgentEndpoint[];
