/**
 * Reminder alerts in the native apps. The planner keeps the app's native side told of what is coming up; the native
 * side rings at the right time, also while the window is hidden, and hands back what was answered there.
 */
import { makeFunctionReference } from 'convex/server';
import { nativeInvoke, nativeOwner } from '../native-development';
import { priorities, type Reminder } from '../reminders/reminder-contract';

type Priority = typeof priorities[number];
/** How an alert is shown. Quiet: none and low priority. Urgent: high and urgent priority. */
export type AlertLevel = 'quiet' | 'normal' | 'urgent';
export const alertLevels = ['quiet', 'normal', 'urgent'] as const;
export const alertLevel = (priority: Priority): AlertLevel =>
  priority === 'high' || priority === 'urgent' ? 'urgent' : priority === 'normal' ? 'normal' : 'quiet';

/** One reminder that will ring, or already should have. */
export type AlertItem = {
  /** The occurrence, which changes with every change to the reminder. */
  id: string;
  reminder: string;
  revision: number;
  title: string;
  description?: string;
  priority: Priority;
  /** When it rings: its snooze if it has one, otherwise its due time. */
  at: number;
  /** A repeating reminder moves to its next time when it is answered. */
  repeats: boolean;
};
/** Only availability and local-day boundaries travel to the notification code. */
export type BriefingWindow = { day: string; ready: boolean; notBefore: number; expiresAt: number; nextMorning: number };
export type ScopedBriefing = { scope: string; value: BriefingWindow };
export type BriefingTap = { key: string; scope: string; expiresAt: number };

/**
 * Where an Android phone reads its plan again while the planner is closed, with the read-only key that lets it
 * (apps/backend/convex/alertKeys.ts). The phone does this before it rings and from time to time while an alert is up,
 * so a reminder answered elsewhere stops ringing and its alert comes down.
 */
export type AlertCheck = { url: string; key: string };
/** Everything that should ring for one signed-in workspace. `scope: null` is signed out: nothing may ring. */
export type AlertPlan = { scope: string; workspace: string; items: AlertItem[]; check?: AlertCheck; briefing?: BriefingWindow } | { scope: null };
/** An answer given on an alert, kept by the native side until the planner has passed it on. */
export type AlertAction = {
  /** A UUID: the operation the server sees, so an answer sent twice applies once. */
  key: string;
  scope: string;
  reminder: string;
  occurrence: string;
  revision: number;
  at: number;
  repeats: boolean;
  kind: 'snooze' | 'done' | 'dismiss' | 'open';
  until?: number;
};
export type AlertSound = 'default' | 'chime' | 'klaxon' | 'siren' | 'mute';
export const alertSounds: [AlertSound, string][] = [['default', 'By priority'], ['chime', 'Chime'], ['klaxon', 'Klaxon'],
  ['siren', 'Siren'], ['mute', 'No sound']];
/** What this device does with alerts. Each platform reports only what it has. */
export type AlertState = {
  enabled: boolean;
  /** Desktop Planner plays the sound itself. Android's sound belongs to its notification channels. */
  sound?: AlertSound;
  /** Desktop: Klaxon starts when the owner signs in. */
  autostart?: boolean;
  /** Android: what the system currently allows. Unasked: Android has not yet shown its own question. */
  notifications?: 'granted' | 'denied' | 'unasked';
  /** One of the three notification categories (low, normal, high priority) is turned off in Android's settings. */
  categoryOff?: boolean;
  briefings?: boolean;
  briefingBlocked?: boolean;
  exactAlarms?: boolean;
  batteryUnrestricted?: boolean;
  /** The owner or the phone has restricted the app in the background, which stops its alarms. */
  backgroundRestricted?: boolean;
};
/** What Android can be asked to allow, or shown the settings for. */
export type AlertFix = 'notifications' | 'exactAlarms' | 'battery';
/** Something Android does that keeps a reminder from arriving, or may make it late, with the way to change it. */
export type AlertIssue = { key: string; text: string; action: string; fix: AlertFix; blocking: boolean };

/** What stands between this phone and a reminder arriving on time, worst first. Empty on desktop and when all is allowed. */
export function alertIssues(state: AlertState | undefined): AlertIssue[] {
  if (!state?.enabled || state.notifications === undefined) return [];
  const issues: AlertIssue[] = [];
  if (state.notifications === 'unasked') {
    issues.push({ key: 'unasked', text: 'Android has not been asked to let Klaxon notify you. Until it is allowed, no reminder can arrive.',
      action: 'Allow notifications', fix: 'notifications', blocking: true });
  } else if (state.notifications === 'denied') {
    issues.push({ key: 'denied', text: 'Notifications are turned off for Klaxon in Android. No reminder can arrive.',
      action: 'Open notification settings', fix: 'notifications', blocking: true });
  } else if (state.categoryOff) {
    issues.push({ key: 'category', text: 'A reminder category is turned off in Android’s notification settings. Reminders of that priority do not arrive.',
      action: 'Open notification settings', fix: 'notifications', blocking: true });
  }
  if (state.backgroundRestricted) {
    issues.push({ key: 'restricted', text: 'Android restricts Klaxon in the background. Reminders do not arrive while Klaxon is closed.',
      action: 'Open app settings', fix: 'battery', blocking: true });
  }
  if (state.exactAlarms === false) {
    issues.push({ key: 'exact', text: 'Exact alarms are not allowed for Klaxon. Android may deliver a reminder some minutes late.',
      action: 'Allow exact alarms', fix: 'exactAlarms', blocking: true });
  }
  if (state.batteryUnrestricted === false && !state.backgroundRestricted) {
    issues.push({ key: 'battery', text: 'Android may delay a reminder to save battery. If reminders arrive late, set Klaxon’s battery use to Unrestricted.',
      action: 'Open app settings', fix: 'battery', blocking: false });
  }
  return issues;
}
/** The switch is a preference. Android can also prevent or delay delivery. */
export function alertSummary(state: AlertState) {
  if (!state.enabled) return 'Off';
  if (state.notifications === 'unasked') return 'Needs permission';
  if (state.notifications === 'denied') return 'Blocked by Android';
  if (state.categoryOff) return 'Some categories are off';
  if (state.backgroundRestricted) return 'Restricted in background';
  if (state.exactAlarms === false || state.batteryUnrestricted === false) return 'On · May be delayed';
  return 'On';
}

export type AlertRequest = { action: 'sync'; payload: string } | { action: 'take' | 'state' } |
  { action: 'settle' | 'set' | 'test' | 'fix'; payload: string };
/** The one native command the planner's alerts use. Every answer is the device's current state or its waiting answers. */
export type AlertsInvoke = <T>(request: AlertRequest) => Promise<T>;

/** The platform whose native side rings, when this build has one. */
export const alertPlatform = nativeOwner?.platform;
export const nativeAlerts: AlertsInvoke | undefined = alertPlatform
  ? request => nativeInvoke(`${alertPlatform}_alerts`, request) : undefined;
/** The native side raises this on the window when an alert was answered or the device's state changed. */
export const alertsEvent = 'klaxon-native-alerts';

/**
 * The server answers "what is due by this instant" with the earliest open reminders. Asked for the far end of time it
 * is the list of what rings next, overdue first, and the question never changes, so the subscription is never re-read
 * for the clock's sake.
 */
export const scheduleAsOf = 8_640_000_000_000_000 - 1;
export const scheduleLimit = 100;
const descriptionLimit = 600;

/**
 * The reminders that ring: open (pending, snoozed, or fired by the server and not yet answered) and activated. An
 * imported reminder that was never activated is dormant and must stay silent.
 */
export function planItems(reminders: Reminder[]): AlertItem[] {
  return reminders.flatMap(reminder => {
    const { occurrence } = reminder;
    if (reminder.dormant || !occurrence || !['pending', 'snoozed', 'fired'].includes(reminder.state)) return [];
    const description = reminder.description?.trim();
    return [{
      id: occurrence.publicId, reminder: reminder.publicId, revision: reminder.revision, title: reminder.title,
      ...(description && { description: description.length > descriptionLimit ? description.slice(0, descriptionLimit - 1) + '…' : description }),
      priority: reminder.priority, at: occurrence.triggerAt, repeats: Boolean(reminder.recurrence),
    }];
  });
}

export const scopeOf = (userId: string, workspaceId: string) => `${userId}/${workspaceId}`;

/** A phone's read-only key for its alert plan. Null: this deployment has no HTTP site to read it from. */
export const alertKeysApi = {
  briefing: makeFunctionReference<'query', { workspaceId: string; tick: number }, BriefingWindow>('alertKeys:briefing'),
  issue: makeFunctionReference<'mutation', { workspaceId: string }, AlertCheck | null>('alertKeys:issue'),
};
