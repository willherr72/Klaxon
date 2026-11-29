import { defineTable } from "convex/server";
import { v } from "convex/values";
import {
  instant,
  localDate,
  priority,
  source,
  timezone,
  weekday,
  workspaceMutableFields,
} from "./values";

const planSource = v.union(v.literal("manual"), v.literal("agent"), v.literal("automation"));

const blockFields = {
  ...workspaceMutableFields,
  startAt: instant,
  endAt: instant,
  overlapPivot: v.optional(v.string()),
  localDate,
  timezone,
  locked: v.boolean(),
  origin: planSource,
  planId: v.optional(v.id("dayPlans")),
};

export const reminderState = v.union(
  v.literal("pending"),
  v.literal("fired"),
  v.literal("snoozed"),
  v.literal("dismissed"),
  v.literal("completed"),
);

export const recurrenceRule = v.union(
  v.object({ kind: v.literal("daily") }),
  v.object({ kind: v.literal("weekly"), weekdays: v.array(weekday) }),
  // Retain 29–31 when present in legacy data. Recurrence policy is a domain decision.
  v.object({ kind: v.literal("monthly"), day: v.number() }),
  v.object({ kind: v.literal("interval"), everySeconds: v.number() }),
);

export const planningTables = {
  timeBlocks: defineTable(v.union(
    v.object({ ...blockFields, taskId: v.id("tasks"), title: v.optional(v.string()) }),
    v.object({ ...blockFields, title: v.string() }),
  ))
    .index("by_workspace_local_date", ["workspaceId", "localDate", "startAt"])
    .index("by_overlap_pivot", ["overlapPivot"])
    .index("by_workspace_pivot_start", ["workspaceId", "overlapPivot", "startAt"])
    .index("by_workspace_pivot_end", ["workspaceId", "overlapPivot", "endAt"])
    .index("by_workspace_task", ["workspaceId", "taskId", "startAt"])
    .index("by_workspace_task_end", ["workspaceId", "taskId", "endAt"])
    .index("by_workspace_task_plan_end", ["workspaceId", "taskId", "planId", "endAt"])
    .index("by_workspace_task_lock_end", ["workspaceId", "taskId", "locked", "endAt"])
    .index("by_workspace_plan", ["workspaceId", "planId", "startAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  dayPlans: defineTable({
    ...workspaceMutableFields,
    localDate,
    timezone,
    briefing: v.optional(v.string()),
    briefingUpdatedAt: v.optional(instant),
    source: planSource,
    focusTaskIds: v.array(v.id("tasks")),
    focusIndexed: v.optional(v.literal(true)),
    focusIndexCount: v.optional(v.number()),
    publishedAt: v.optional(instant),
    needsReplan: v.optional(v.boolean()),
    staleTaskPublicIds: v.optional(v.array(v.string())),
  })
    .index("by_workspace_local_date", ["workspaceId", "localDate"])
    .index("by_workspace_published", ["workspaceId", "publishedAt"])
    .index("by_workspace_focus_indexed_date", ["workspaceId", "focusIndexed", "localDate"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  dayPlanFocusTasks: defineTable({
    workspaceId: v.id("workspaces"),
    planId: v.id("dayPlans"),
    taskId: v.id("tasks"),
    localDate,
  }).index("by_workspace_task_date_plan", ["workspaceId", "taskId", "localDate", "planId"]),

  reminders: defineTable({
    ...workspaceMutableFields,
    taskId: v.optional(v.id("tasks")),
    title: v.string(),
    description: v.optional(v.string()),
    priority,
    dueAt: instant,
    timezone,
    state: reminderState,
    recurrence: v.optional(recurrenceRule),
    recurrenceAnchorAt: v.optional(instant),
    recurrenceBasis: v.optional(v.union(v.literal("local_timezone"), v.literal("legacy_utc"))),
    snoozeUntil: v.optional(instant),
    // Pending and snoozed rows carry snoozeUntil ?? dueAt. Other states omit it.
    nextTriggerAt: v.optional(instant),
    source: v.optional(source),
    tags: v.optional(v.array(v.string())),
  })
    .index("by_workspace_state_trigger", ["workspaceId", "state", "nextTriggerAt"])
    .index("by_workspace_state_snooze_due", ["workspaceId", "state", "snoozeUntil", "dueAt"])
    .index("by_workspace_due_at", ["workspaceId", "dueAt"])
    .index("by_workspace_task", ["workspaceId", "taskId", "dueAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),

  reminderOccurrences: defineTable({
    ...workspaceMutableFields,
    reminderId: v.id("reminders"),
    reminderPublicId: v.optional(v.string()),
    reminderTitle: v.optional(v.string()),
    reminderRevision: v.number(),
    occurrenceKey: v.string(),
    dueAt: instant,
    timezone,
    snoozeUntil: v.optional(instant),
    state: v.union(reminderState, v.literal("cancelled")),
    deliveryState: v.union(
      v.literal("disabled"),
      v.literal("scheduled"),
      v.literal("attempted"),
      v.literal("accepted_by_provider"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    acknowledgedAt: v.optional(instant),
    firedAt: v.optional(instant),
    firedBy: v.optional(v.literal("deliveryWorker")),
    rolledOverAt: v.optional(instant),
    jobId: v.optional(v.id("_scheduled_functions")),
  })
    .index("by_workspace_occurrence_key", ["workspaceId", "occurrenceKey"])
    .index("by_workspace_reminder_due_at", ["workspaceId", "reminderId", "dueAt"])
    .index("by_workspace_due_at", ["workspaceId", "dueAt"])
    .index("by_workspace_public_id", ["workspaceId", "publicId"]),
};
