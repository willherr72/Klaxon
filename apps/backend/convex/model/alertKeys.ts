import { defineTable } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { preferenceRow, visiblePreferences } from "./calendarStore";
import { addLocalDays, zonedClock } from "./calendarTime";
import { dayPlanRow } from "./scheduling";
import { dueReminders } from "./reminderStore";

/**
 * Keys that let a phone read its reminder alerts while the planner is closed.
 *
 * The Android app rings from a saved copy of the upcoming reminders, which the planner page keeps up to date while it
 * runs. With the app closed, the phone's sign-in cannot be refreshed safely, so each planner session hands the phone a
 * key that does one thing: read the alert plan of one workspace for one owner, as the planner would hand it over. It
 * cannot change anything. It lasts thirty days, a new session issues a new one, signing out erases it from the phone,
 * and it stops working the moment its owner loses access to the workspace.
 */
export const alertKeyTables = {
  alertKeys: defineTable({
    workspaceId: v.id("workspaces"),
    userId: v.id("users"),
    keyHash: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),
  }).index("by_key_hash", ["keyHash"]).index("by_workspace_user", ["workspaceId", "userId", "createdAt"]),
};

export const alertKeyLifetimeMs = 30 * 86_400_000;
/** Phones signed in to one workspace at a time. Issuing beyond this drops the oldest key. */
const keysPerOwner = 5;
const keyPattern = /^kla_[A-Za-z0-9_-]{43}$/;
export const alertPlanLimit = 100;
const descriptionLimit = 600;

export function newAlertKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "kla_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hashAlertKey(key: string) {
  if (!keyPattern.test(key)) return null;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function issueAlertKey(db: DatabaseWriter, workspaceId: Id<"workspaces">, userId: Id<"users">, now: number) {
  const key = newAlertKey();
  const keyHash = (await hashAlertKey(key))!;
  const existing = await db.query("alertKeys").withIndex("by_workspace_user", q =>
    q.eq("workspaceId", workspaceId).eq("userId", userId)).order("desc").collect();
  for (const old of existing.slice(keysPerOwner - 1)) await db.delete("alertKeys", old._id);
  for (const old of existing.slice(0, keysPerOwner - 1)) if (old.expiresAt <= now) await db.delete("alertKeys", old._id);
  await db.insert("alertKeys", { workspaceId, userId, keyHash, createdAt: now, expiresAt: now + alertKeyLifetimeMs });
  return key;
}

export async function alertKeyRow(db: DatabaseReader, keyHash: string) {
  return db.query("alertKeys").withIndex("by_key_hash", q => q.eq("keyHash", keyHash)).unique();
}

// Both direct publication and approved previews write the day's briefing.
// Only send the local day and its delivery window to a background reader.
// No briefing text, task names or unpublished proposals belong in an alert.
export async function briefingWindow(db: DatabaseReader, workspaceId: Id<"workspaces">, userId: Id<"users">, now: number) {
  const { timezone } = visiblePreferences(await preferenceRow(db, workspaceId, userId));
  const clock = zonedClock(timezone);
  const day = clock.date(now);
  const tomorrow = addLocalDays(day, 1);
  const plan = await dayPlanRow(db, workspaceId, day);
  return {
    day, ready: !!plan?.briefing?.trim() && plan.briefingUpdatedAt !== undefined,
    notBefore: clock.at(day, 7 * 60), expiresAt: clock.at(tomorrow, 0), nextMorning: clock.at(tomorrow, 7 * 60),
  };
}

type AlertItem = {
  id: string; reminder: string; revision: number; title: string; description?: string;
  priority: Doc<"reminders">["priority"]; at: number; repeats: boolean;
};

/**
 * The alert plan the planner page hands the phone (apps/web/src/alerts/alert-contract.ts, planItems): the open,
 * activated reminders that ring next, overdue first. The scope is the planner's, so the phone can tell it is the same
 * account and workspace its saved plan belongs to.
 */
export async function alertPlan(db: DatabaseReader, key: Doc<"alertKeys">) {
  const workspace = await db.get("workspaces", key.workspaceId);
  if (!workspace) return null;
  const { items } = await dueReminders(db, key.workspaceId, 8_640_000_000_000_000 - 1, alertPlanLimit);
  const plan: AlertItem[] = items.flatMap(reminder => {
    const { occurrence } = reminder;
    if (reminder.dormant || !occurrence || !["pending", "snoozed", "fired"].includes(reminder.state)) return [];
    const description = reminder.description?.trim();
    return [{
      id: occurrence.publicId, reminder: reminder.publicId, revision: reminder.revision, title: reminder.title,
      ...(description && { description: description.length > descriptionLimit ? description.slice(0, descriptionLimit - 1) + "…" : description }),
      priority: reminder.priority, at: occurrence.triggerAt, repeats: Boolean(reminder.recurrence),
    }];
  });
  return { scope: `${key.userId}/${key.workspaceId}`, workspace: workspace.publicId, items: plan };
}
