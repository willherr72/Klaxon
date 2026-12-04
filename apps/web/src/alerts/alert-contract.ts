/**
 * Reminder alerts in the native apps. The planner keeps the app's native side told of what is coming up; the native
 * side rings at the right time, also while the window is hidden, and hands back what was answered there.
 */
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
/** Everything that should ring for one signed-in workspace. `scope: null` is signed out: nothing may ring. */
export type AlertPlan = { scope: string; workspace: string; items: AlertItem[] } | { scope: null };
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
  /** Windows plays the sound itself. Android's sound belongs to its notification channels. */
  sound?: AlertSound;
  /** Windows: Klaxon starts, hidden, when the owner signs in to Windows. */
  autostart?: boolean;
  /** Android: what the system currently allows. */
  notifications?: 'granted' | 'denied' | 'unasked';
  exactAlarms?: boolean;
  batteryUnrestricted?: boolean;
};
export type AlertRequest = { action: 'sync'; payload: string } | { action: 'take' | 'state' } |
  { action: 'settle' | 'set' | 'test' | 'fix'; payload: string };
/** The one native command the planner's alerts use. Every answer is the device's current state or its waiting answers. */
export type AlertsInvoke = <T>(request: AlertRequest) => Promise<T>;

/** The platform whose native side rings, when this build has one. */
export const alertPlatform = nativeOwner?.platform === 'windows' ? nativeOwner.platform : undefined;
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
