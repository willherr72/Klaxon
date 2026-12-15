import { makeFunctionReference } from 'convex/server';
import type { TaskStatus } from '../contracts';
import type { TaskOrigin } from '../ui/task-origin';

export type BoardReference = { provider: 'linear' | 'github'; label: string; url: string };
export type BoardTask = {
  publicId: string; title: string; status: TaskStatus; revision: number;
  priority: 'none' | 'low' | 'normal' | 'high' | 'urgent';
  plannedDate?: string; estimateMinutes?: number; rank: number;
  deadline?: { kind: 'instant'; at: number; timezone?: string } | { kind: 'date'; date: string };
  waitingPerson?: string; followUpDate?: string;
  origin?: TaskOrigin; originProvider?: string; repeats?: true; reference?: BoardReference; tags?: string[];
  /** Why an open task not planned for today is in today's column: planned earlier, due, or a follow-up date. */
  carry?: 'earlier' | 'due' | 'followUp';
};
export type BoardColumn = { localDate: string; tasks: BoardTask[]; partial: boolean };
export type Board = { from: string; columns: BoardColumn[] };

/** Unplanned or waiting tasks shown in the side panel's backlog. */
export type BacklogTask = {
  publicId: string; title: string; status: TaskStatus; revision: number; priority?: BoardTask['priority'];
  estimateMinutes?: number; waitingPerson?: string; followUpDate?: string; plannedDate?: string; tags?: string[];
};
export type BacklogPage = { page: BacklogTask[]; isDone: boolean; continueCursor: string };

export type BoardPatch = Partial<{ status: Exclude<TaskStatus, 'archived'>; plannedDate: string | null }>;
export type BoardCommand =
  | { kind: 'task.create'; publicId: string; title: string; status: Exclude<TaskStatus, 'archived'>; plannedDate?: string }
  | { kind: 'task.update'; publicId: string; expectedRevision: number; patch: BoardPatch };

export const boardMutations = {
  apply: makeFunctionReference<'mutation', { workspaceId: string; operationId: string; command: BoardCommand },
    { revision: number; activityEventId: string }>('tasks:apply'),
};

export const boardQueries = {
  board: makeFunctionReference<'query', { workspaceId: string; from: string; days: number;
    today?: { localDate: string; timezone: string } }, Board>('agenda:board'),
  backlog: makeFunctionReference<'query', { workspaceId: string; filter: { kind: 'backlog'; status: 'inbox' | 'waiting' };
    paginationOpts: { cursor: string | null; numItems: number } }, BacklogPage>('tasks:list'),
};

export const boardDays = 5;
export const boardPanels = ['calendar', 'backlog', 'pullRequests', 'reminders', 'dot'] as const;
export type BoardPanel = typeof boardPanels[number];
export const boardPanelLabels: Record<BoardPanel, string> = {
  calendar: 'Calendar', backlog: 'Backlog', pullRequests: 'Pull requests', reminders: 'Reminders', dot: "Dot's plan",
};

/** `1:30` for 90 minutes; tabular in the UI so columns of durations line up. */
export function formatMinutes(minutes: number) {
  const whole = Math.max(0, Math.round(minutes));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Spoken form of a duration, so screen readers do not read `1:30` as a clock time. */
export function spokenMinutes(minutes: number) {
  const whole = Math.max(0, Math.round(minutes));
  const hours = Math.floor(whole / 60);
  const rest = whole % 60;
  const parts = [hours ? `${hours} hour${hours === 1 ? '' : 's'}` : '', rest ? `${rest} minute${rest === 1 ? '' : 's'}` : ''];
  return parts.filter(Boolean).join(' ') || '0 minutes';
}

/** "9:30 am", as the approved mockup writes clock times on cards. */
export function cardClock(format: Intl.DateTimeFormat, instant: number) {
  return format.format(instant).replace(/[AP]M$/, period => period.toLowerCase());
}

/** "9:30", for lists that are already in time order, such as the phone schedule. */
export function bareClock(format: Intl.DateTimeFormat, instant: number) {
  return format.format(instant).replace(/\s?[AP]M$/i, '');
}

/** "45 min", "1h" or "1h 30m". */
export function durationLabel(minutes: number) {
  const whole = Math.max(0, Math.round(minutes));
  if (whole < 60) return `${whole} min`;
  return `${Math.floor(whole / 60)}h${whole % 60 ? ` ${whole % 60}m` : ''}`;
}

export const priorityChips: Partial<Record<BoardTask['priority'], { label: string; spoken: string }>> = {
  urgent: { label: 'P1', spoken: 'Urgent priority' },
  high: { label: 'P2', spoken: 'High priority' },
};

/** Read a stored preference without failing in private windows or when storage is blocked. */
export function readPreference<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = globalThis.localStorage?.getItem(key);
    return value && (allowed as readonly string[]).includes(value) ? value as T : fallback;
  } catch {
    return fallback;
  }
}

export function writePreference(key: string, value: string) {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // A blocked store only loses the remembered layout.
  }
}
