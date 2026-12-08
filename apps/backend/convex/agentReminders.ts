import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import { completeAgentReminderArgs, createAgentReminderArgs, getAgentReminderArgs, portableReminderReceipt, snoozeAgentReminderArgs,
  updateAgentReminderArgs } from "./model/agentReminders";
import { checkedReason } from "./model/agentTasks";
import { reminderByPublicId, visibleReminder } from "./model/reminderStore";
import { acknowledgeReminder, createReminder, updateReminder } from "./model/reminderWrites";

const authArgs = { ...agentAuthArgs, workspacePublicId: v.string(), origin: v.optional(v.literal("mcp")) };

async function reminderPrincipal(ctx: MutationCtx, auth: Parameters<typeof authorizeAgent>[1],
  origin: "mcp" | undefined, reason: string) {
  const { workspace, actor } = await authorizeAgent(ctx.db, auth, "reminders:write");
  return { workspace, actor, origin: origin ?? ("api" as const), agentReason: checkedReason(reason) };
}

export const create = internalMutation({
  args: { ...authArgs, ...createAgentReminderArgs.fields },
  handler: async (ctx, { origin, reason, publicId, operationId, reminder, ...auth }) => {
    const principal = await reminderPrincipal(ctx, auth, origin, reason);
    return portableReminderReceipt(ctx.db, await createReminder(ctx, principal, operationId, reminder, publicId));
  },
});

export const update = internalMutation({
  args: { ...authArgs, ...updateAgentReminderArgs.fields },
  handler: async (ctx, { origin, reason, publicId, operationId, expectedRevision, patch, ...auth }) => {
    const principal = await reminderPrincipal(ctx, auth, origin, reason);
    return portableReminderReceipt(ctx.db, await updateReminder(ctx, principal, { publicId, operationId, expectedRevision }, patch));
  },
});

export const snooze = internalMutation({
  args: { ...authArgs, ...snoozeAgentReminderArgs.fields },
  handler: async (ctx, { origin, reason, publicId, operationId, expectedRevision, occurrencePublicId, snoozeUntil, ...auth }) => {
    const principal = await reminderPrincipal(ctx, auth, origin, reason);
    return portableReminderReceipt(ctx.db, await acknowledgeReminder(ctx, principal,
      { publicId, operationId, expectedRevision, occurrencePublicId }, { kind: "snooze", snoozeUntil }));
  },
});

/** The same view the app reads, less the import source. The grant's workspace scopes the lookup. */
export const get = internalQuery({
  args: { ...agentAuthArgs, workspacePublicId: v.string(), ...getAgentReminderArgs.fields },
  handler: async ({ db }, { publicId, ...auth }) => {
    // Every reminder write already returns the whole reminder, so reading one needs no wider grant.
    const { workspaceId } = await authorizeAgent(db, auth, "reminders:write");
    const row = await reminderByPublicId(db, workspaceId, publicId);
    if (!row) throw new ConvexError("NOT_FOUND");
    const { source: _source, ...reminder } = await visibleReminder(db, row);
    return reminder;
  },
});

/**
 * Done, as the app's Done button does it: a one-time reminder completes, and a repeating one closes this occurrence
 * and moves to its next, so the series keeps repeating.
 */
export const complete = internalMutation({
  args: { ...authArgs, ...completeAgentReminderArgs.fields },
  handler: async (ctx, { origin, reason, publicId, operationId, expectedRevision, occurrencePublicId, ...auth }) => {
    const principal = await reminderPrincipal(ctx, auth, origin, reason);
    const args = { publicId, operationId, expectedRevision, occurrencePublicId };
    const done = async (kind: "complete" | "dismiss") =>
      portableReminderReceipt(ctx.db, await acknowledgeReminder(ctx, principal, args, { kind }));
    // Acknowledging never changes the repeat rule, so a retry picks the same action as the first attempt.
    const row = await reminderByPublicId(ctx.db, principal.workspace._id, publicId);
    if (row) return done(row.recurrence ? "dismiss" : "complete");
    // Deleted since: a retry still replays its receipt, whichever action it recorded. Neither attempt writes before failing.
    try {
      return await done("complete");
    } catch (error) {
      if (!(error instanceof ConvexError) || (error.data as { code?: string })?.code !== "OPERATION_ID_CONFLICT") throw error;
      return done("dismiss");
    }
  },
});
