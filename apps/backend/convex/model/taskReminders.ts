import type { Doc } from "../_generated/dataModel";
import type { DatabaseWriter, MutationCtx } from "../_generated/server";
import { armDelivery } from "./deliveryStore";
import { deliveryConfiguration } from "./deliverySecrets";
import { nextReminderDue } from "./reminderRecurrence";
import { closeOccurrence, hasCurrentOccurrence, materializeOccurrence, storedOccurrence, triggerAt } from "./reminderStore";

type Task = Doc<"tasks">;
type Reminder = Doc<"reminders">;
/** The scheduler is optional: without it a closed reminder's queued push is dropped when it runs, and a reopened one is not pushed. */
export type ReminderScheduler = Pick<MutationCtx, "db" | "scheduler">;

const finished = (status: Task["status"]) => status === "done" || status === "archived";

function linked(db: DatabaseWriter, task: Task) {
  return db.query("reminders").withIndex("by_workspace_task", q =>
    q.eq("workspaceId", task.workspaceId).eq("taskId", task._id)).collect();
}

async function rearm(db: DatabaseWriter, scheduler: ReminderScheduler | undefined, reminder: Reminder, now: number) {
  const id = await materializeOccurrence(db, reminder);
  if (!id || !scheduler || !deliveryConfiguration()) return;
  const occurrence = await db.get("reminderOccurrences", id);
  if (occurrence && !occurrence.jobId) await armDelivery(scheduler as MutationCtx, occurrence, now);
}

async function close(db: DatabaseWriter, scheduler: ReminderScheduler | undefined,
  occurrence: Doc<"reminderOccurrences">, state: "completed" | "dismissed", now: number) {
  if (occurrence.jobId && scheduler) await scheduler.scheduler.cancel(occurrence.jobId);
  await closeOccurrence(db, occurrence, state, now);
}

/**
 * Keeps a task's reminders in step with the task, so a reminder stops ringing on every device once its task is done.
 *
 * Finishing a task (done or archived) completes its open reminders, stamped with the moment the task finished. Opening
 * the task again, by Reopen, Restore or undo, brings back the reminders stamped with that moment and left untouched
 * since. A repeating reminder on a repeating task moves to the task's next instance instead, and if it is due, on to
 * its next time. An imported reminder that was never activated stays as it is.
 */
export async function followTaskReminders(db: DatabaseWriter, before: Task, after: Task, now: number,
  scheduler?: ReminderScheduler, successor?: Task) {
  if (finished(before.status) === finished(after.status)) return;
  if (finished(after.status)) {
    for (const reminder of await linked(db, before)) {
      if (!hasCurrentOccurrence(reminder)) continue;
      const occurrence = await storedOccurrence(db, reminder);
      // Dormant: it never rings, and leaving it keeps it dormant.
      if (!occurrence) continue;
      const revision = reminder.revision + 1;
      if (successor && reminder.recurrence) {
        const due = reminder.state === "fired" || triggerAt(reminder) <= now;
        const nextDueAt = due ? nextReminderDue(reminder, now) : undefined;
        if (due && nextDueAt === undefined) {
          await close(db, scheduler, occurrence, "completed", now);
          await db.patch("reminders", reminder._id, { taskId: successor._id, state: "completed", snoozeUntil: undefined,
            nextTriggerAt: undefined, revision, updatedAt: now });
          continue;
        }
        if (!due) {
          // Its next time is still ahead: the occurrence stands, so the revision does too.
          await db.patch("reminders", reminder._id, { taskId: successor._id });
          continue;
        }
        await close(db, scheduler, occurrence, "dismissed", now);
        const moved = { ...reminder, taskId: successor._id, state: "pending" as const, snoozeUntil: undefined, dueAt: nextDueAt!,
          nextTriggerAt: nextDueAt, recurrenceAnchorAt: reminder.recurrenceAnchorAt ?? reminder.dueAt, revision, updatedAt: now };
        const { _id, _creationTime, ...fields } = moved;
        await db.patch("reminders", _id, fields);
        await rearm(db, scheduler, moved, now);
        continue;
      }
      await close(db, scheduler, occurrence, "completed", now);
      await db.patch("reminders", reminder._id, { state: "completed", snoozeUntil: undefined, nextTriggerAt: undefined,
        recurrenceAnchorAt: reminder.recurrence ? reminder.recurrenceAnchorAt ?? reminder.dueAt : undefined, revision, updatedAt: now });
    }
    return;
  }
  const finishedAt = before.status === "done" ? before.completedAt : before.archivedAt;
  if (finishedAt === undefined) return;
  for (const reminder of await linked(db, before)) {
    if (reminder.state !== "completed" || reminder.updatedAt !== finishedAt) continue;
    const reopened = { ...reminder, state: "pending" as const, nextTriggerAt: reminder.dueAt, revision: reminder.revision + 1, updatedAt: now };
    const { _id, _creationTime, ...fields } = reopened;
    await db.patch("reminders", _id, fields);
    await rearm(db, scheduler, reopened, now);
  }
}
