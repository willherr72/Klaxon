import { v } from "convex/values";
import type { DatabaseReader } from "../_generated/server";
import type { AgentEndpoint } from "./agentEndpoints";
import { portableReceipt } from "./agentTasks";
import type { OperationResult } from "./operations";
import { reminderInput, reminderPatch } from "./reminderWrites";

const write = { publicId: v.string(), operationId: v.string(), reason: v.string() };
const revise = { ...write, expectedRevision: v.number() };

export const createAgentReminderArgs = v.object({ ...write, reminder: reminderInput });
export const updateAgentReminderArgs = v.object({ ...revise, patch: reminderPatch });
export const snoozeAgentReminderArgs = v.object({ ...revise, occurrencePublicId: v.optional(v.string()), snoozeUntil: v.number() });
export const getAgentReminderArgs = v.object({ publicId: v.string() });
export const completeAgentReminderArgs = v.object({ ...revise, occurrencePublicId: v.string() });

export const agentReminderEndpoints = [
  { name: "create_reminder", path: "reminders/create", handler: "agentReminders:create", kind: "mutation",
    scope: "reminders:write", schema: createAgentReminderArgs,
    description: "Create one reminder with a public ID and reason. Related tasks must belong to the selected workspace." },
  { name: "update_reminder", path: "reminders/update", handler: "agentReminders:update", kind: "mutation",
    scope: "reminders:write", schema: updateAgentReminderArgs,
    description: "Edit a reminder at its exact revision. Retry with the original arguments and operation ID." },
  { name: "snooze_reminder", path: "reminders/snooze", handler: "agentReminders:snooze", kind: "mutation",
    scope: "reminders:write", schema: snoozeAgentReminderArgs,
    description: "Snooze the current reminder at its exact revision to a later future instant. An occurrence public ID additionally checks the current occurrence." },
  { name: "get_reminder", path: "reminders/get", handler: "agentReminders:get", kind: "query",
    scope: "reminders:write", schema: getAgentReminderArgs,
    description: "Read one reminder by public ID: its description (which holds any notes and to-dos), revision, linked task, " +
      "repeat rule and current occurrence. Pass the revision and occurrence public ID to complete_reminder or snooze_reminder." },
  { name: "complete_reminder", path: "reminders/complete", handler: "agentReminders:complete", kind: "mutation",
    scope: "reminders:write", schema: completeAgentReminderArgs,
    description: "Mark a reminder's current occurrence done, as Done does in the app, at its exact revision and occurrence public ID " +
      "(from get_reminder). Its pending alert is cancelled. A one-time reminder becomes completed; a repeating reminder moves to " +
      "its next occurrence and keeps repeating. The reminder is not deleted and its linked task is not completed (use " +
      "complete_task for that). Copy anything worth keeping from its description first. Retry with the original arguments and operation ID." },
] as const satisfies readonly AgentEndpoint[];

export async function portableReminderReceipt(db: DatabaseReader, result: OperationResult) {
  if (!result.reminderSnapshot) throw new Error("Reminder operation snapshot missing");
  return { ...await portableReceipt(db, result), reminder: result.reminderSnapshot };
}
