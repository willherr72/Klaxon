import { defineTable } from "convex/server";
import { v } from "convex/values";
import { storedAutonomyPolicy } from "./autonomyValues";
import {
  deadline,
  instant,
  localDate,
  mutableFields,
  priority,
  projectAreaBucket,
  provider,
  source,
  taskRepeat,
  taskTimeline,
  taskStatus,
  unarchivedTaskStatus,
  timezone,
  weekday,
  workspaceMutableFields,
} from "./values";

const workWindow = v.object({
  weekday,
  startMinute: v.number(),
  endMinute: v.number(),
});

export const workTables = {
  // App-owned user ID supplied by the Convex Auth component's create callback.
  users: defineTable({
    personalWorkspaceId: v.optional(v.id("workspaces")),
    startupPreference: v.optional(v.object({
      revision: v.number(),
      workspaceId: v.optional(v.id("workspaces")),
    })),
  }),

  startupPreferenceReceipts: defineTable({
    ownerId: v.id("users"),
    operationId: v.string(),
    workspaceId: v.id("workspaces"),
    expectedRevision: v.number(),
    isPersonal: v.boolean(),
  }).index("by_owner_operation", ["ownerId", "operationId"]),

  workspaces: defineTable({
    ...mutableFields,
    ownerId: v.id("users"),
    name: v.string(),
    legacyImport: v.optional(v.literal(true)),
    // Progress of moving this import workspace into the owner's planner (model/legacyMove.ts).
    legacyMove: v.optional(v.object({
      destinationId: v.id("workspaces"), phase: v.number(), cursor: v.union(v.string(), v.null()),
      moved: v.number(), skipped: v.number(), startedAt: instant,
    })),
  })
    .index("by_owner", ["ownerId"])
    .index("by_public_id", ["publicId"]),

  memberships: defineTable({
    ...workspaceMutableFields,
    userId: v.id("users"),
    role: v.union(v.literal("owner"), v.literal("planner"), v.literal("reader")),
  })
    .index("by_workspace_user", ["workspaceId", "userId"])
    .index("by_user_workspace", ["userId", "workspaceId"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  preferences: defineTable({
    ...workspaceMutableFields,
    userId: v.id("users"),
    timezone,
    workHours: v.array(workWindow),
    breaks: v.optional(v.array(workWindow)),
    bufferMinutes: v.optional(v.number()),
    autonomyPolicy: storedAutonomyPolicy,
    notificationSettings: v.object({
      enabled: v.boolean(),
      webPush: v.boolean(),
      native: v.boolean(),
    }),
    importFilters: v.array(v.object({
      provider,
      connectionId: v.optional(v.id("integrationConnections")),
      assignedOnly: v.optional(v.boolean()),
      scopeIds: v.optional(v.array(v.string())),
      excludedObjectIds: v.optional(v.array(v.string())),
    })),
  })
    .index("by_workspace_user", ["workspaceId", "userId"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  projects: defineTable({
    ...workspaceMutableFields,
    name: v.string(),
    area: v.optional(v.string()),
    areaBucket: v.optional(projectAreaBucket),
    rank: v.number(),
    archivedAt: v.optional(instant),
    workstreams: v.optional(v.array(v.string())),
    board: v.optional(v.object({ laneIds: v.array(v.id("lanes")) })),
  })
    .index("by_workspace_rank", ["workspaceId", "rank"])
    .index("by_workspace_area_rank", ["workspaceId", "areaBucket", "rank"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  lanes: defineTable({
    ...workspaceMutableFields,
    name: v.string(),
    area: v.optional(v.string()),
    projectId: v.optional(v.id("projects")),
    rank: v.number(),
    isDefault: v.boolean(),
    archivedAt: v.optional(instant),
  })
    .index("by_workspace_rank", ["workspaceId", "rank", "createdAt", "publicId"])
    .index("by_workspace_project_rank", ["workspaceId", "projectId", "rank"])
    .index("by_workspace_project_active_rank", ["workspaceId", "projectId", "archivedAt", "rank"])
    .index("by_workspace_default", ["workspaceId", "isDefault"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  tasks: defineTable({
    ...workspaceMutableFields,
    title: v.string(),
    description: v.optional(v.string()),
    status: taskStatus,
    priority,
    rank: v.number(),
    // Optional observed order when imported tasks share the same lane and rank.
    rankTieBreak: v.optional(v.number()),
    projectId: v.optional(v.id("projects")),
    laneId: v.optional(v.id("lanes")),
    workstream: v.optional(v.string()),
    timeline: v.optional(taskTimeline),
    plannedDate: v.optional(localDate),
    repeat: v.optional(taskRepeat),
    repeatSuccessorPublicId: v.optional(v.string()),
    deadline: v.optional(deadline),
    estimateMinutes: v.optional(v.number()),
    source: v.optional(source),
    tags: v.optional(v.array(v.string())),
    waitingReason: v.optional(v.string()),
    waitingPerson: v.optional(v.string()),
    followUpDate: v.optional(localDate),
    completedAt: v.optional(instant),
    // Workspace completion day for Backlog and carried cards. The original plan stays intact.
    backlogCompletedOn: v.optional(localDate),
    archivedAt: v.optional(instant),
    archivedFromStatus: v.optional(unarchivedTaskStatus),
    // Set on a task GitHub discovery made for a pull request. Such a task is listed on the
    // Pull requests page and kept out of the Backlog, the Inbox page and their counts.
    tracksPullRequest: v.optional(v.literal(true)),
  })
    .index("by_workspace_status", ["workspaceId", "status"])
    .index("by_workspace_status_rank", ["workspaceId", "status", "rank", "rankTieBreak"])
    .index("by_workspace_status_backlog_rank", ["workspaceId", "status", "tracksPullRequest", "rank", "rankTieBreak"])
    .index("by_workspace_backlog_priority", ["workspaceId", "status", "tracksPullRequest", "priority", "rank", "rankTieBreak"])
    .index("by_workspace_status_planned_date", ["workspaceId", "status", "plannedDate"])
    .index("by_workspace_status_planned_rank", ["workspaceId", "status", "plannedDate", "rank", "publicId"])
    .index("by_workspace_status_completion_plan", ["workspaceId", "status", "backlogCompletedOn", "plannedDate", "rank", "publicId"])
    .index("by_workspace_status_planned_priority_rank", ["workspaceId", "status", "plannedDate", "priority", "rank", "publicId"])
    .index("by_workspace_status_deadline_date", ["workspaceId", "status", "deadline.date"])
    .index("by_workspace_status_deadline_at", ["workspaceId", "status", "deadline.at"])
    .index("by_workspace_planned_date", ["workspaceId", "plannedDate"])
    .index("by_workspace_deadline_date", ["workspaceId", "deadline.date"])
    .index("by_workspace_deadline_at", ["workspaceId", "deadline.at"])
    // Board reads and relative moves must agree on ties, including Convex's final creation-time key.
    .index("by_workspace_project_rank", ["workspaceId", "projectId", "rank", "rankTieBreak"])
    .index("by_project_queue", ["workspaceId", "projectId", "status", "priority", "rank", "rankTieBreak"])
    .index("by_workspace_project_workstream", ["workspaceId", "projectId", "workstream"])
    .index("by_workspace_project_lane_rank", ["workspaceId", "projectId", "laneId", "rank", "rankTieBreak"])
    .index("by_workspace_lane_rank", ["workspaceId", "laneId", "rank", "rankTieBreak"])
    .index("by_workspace_status_follow_up_date", ["workspaceId", "status", "followUpDate"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"])
    .searchIndex("search_title", {
      searchField: "title",
      filterFields: ["workspaceId", "status", "projectId"],
    })
    .searchIndex("search_description", { searchField: "description", filterFields: ["workspaceId"] }),

  taskSteps: defineTable({
    ...workspaceMutableFields,
    taskId: v.id("tasks"),
    title: v.string(),
    completed: v.boolean(),
    completedAt: v.optional(instant),
    rank: v.number(),
  })
    .index("by_workspace_task_rank", ["workspaceId", "taskId", "rank", "publicId"])
    .index("by_workspace_task_completion_rank", ["workspaceId", "taskId", "completed", "rank", "publicId"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  retiredStepIds: defineTable({ workspaceId: v.id("workspaces"), publicId: v.string(), deletedAt: instant })
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  captures: defineTable({
    ...workspaceMutableFields,
    body: v.string(),
    tags: v.array(v.string()),
    source: v.optional(source),
    localDate: v.optional(localDate),
    promotedTaskId: v.optional(v.id("tasks")),
    archivedAt: v.optional(instant),
  })
    .index("by_workspace_inbox", ["workspaceId", "archivedAt", "promotedTaskId", "createdAt"])
    .index("by_workspace_local_date", ["workspaceId", "localDate"])
    .index("by_workspace_created_at", ["workspaceId", "createdAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"])
    .searchIndex("search_body", { searchField: "body", filterFields: ["workspaceId"] }),

  dayNotes: defineTable({
    ...workspaceMutableFields,
    localDate,
    body: v.string(),
    tags: v.optional(v.array(v.string())),
    source: v.optional(source),
  })
    .index("by_workspace_local_date", ["workspaceId", "localDate"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"])
    .searchIndex("search_body", { searchField: "body", filterFields: ["workspaceId"] }),
};
