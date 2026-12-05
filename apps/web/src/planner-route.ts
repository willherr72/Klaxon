import type { PlannerDestination } from './planner-shell/routes';
import { validDate } from './calendar/calendar-clock';

const board = { id: 'board', href: '#/board', kind: 'board' } as const;
const today = { id: 'today', href: '#/today', kind: 'overview' } as const;
const inbox = { id: 'inbox', href: '#/inbox', kind: 'page' } as const;
const dayNotes = { id: 'dayNotes', href: '#/day-notes', kind: 'page' } as const;
const reminders = { id: 'reminders', href: '#/reminders', kind: 'page' } as const;
/** Thoughts (captures) are a tab of the Notes page. The route keeps its internal id, `capture`. */
const thoughts = { id: 'capture', href: '#/thoughts', kind: 'page' } as const;
export const destinations = [
  board,
  today,
  inbox,
  { id: 'upcoming', href: '#/upcoming', kind: 'overview' },
  { id: 'projects', href: '#/projects', kind: 'page' },
  { id: 'calendar', href: '#/calendar', kind: 'page' },
  { id: 'waiting', href: '#/waiting', kind: 'overview' },
  { id: 'pullRequests', href: '#/pull-requests', kind: 'page' },
  thoughts,
  dayNotes,
  { id: 'activity', href: '#/activity', kind: 'page' },
  reminders,
  // Dot's briefing and suggestions. Phones list it under More; desktop reaches it from the Board's Dot panel or search.
  { id: 'dot', href: '#/dot', kind: 'page' },
  { id: 'settings', href: '#/settings', kind: 'page' },
] as const satisfies readonly (PlannerDestination & { kind: 'board' | 'page' | 'overview' })[];

type Destination = typeof destinations[number];

/**
 * Addresses that name a Notes tab another way, or that older links still use. `#/capture` was the Capture page:
 * it now opens Notes on its Thoughts tab, ready to type.
 */
export const captureHref = '#/capture';
const aliases: Readonly<Record<string, Destination>> = {
  [captureHref]: thoughts,
  '#/notes': dayNotes,
  '#/notes?view=notes': dayNotes,
  '#/notes?view=thoughts': thoughts,
  '#/day-notes?view=notes': dayNotes,
  '#/day-notes?view=thoughts': thoughts,
};
export type Route = { view: Destination; publicId?: string; localDate?: string; reminderPublicId?: string };

export function taskHref(publicId: string) {
  return `#/tasks/${encodeURIComponent(publicId)}`;
}

export function dayNoteHref(localDate: string) {
  return dayNotes.href + '/' + localDate;
}

export function validReminderLinkId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && !/[\s\uD800-\uDFFF]/u.test(id)
    && !Array.from(id).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export function reminderHref(publicId: string) {
  return reminders.href + '/' + encodeURIComponent(publicId);
}

export function readRoute(hash: string, taskView?: Destination['id'], taskViewDate?: string, taskViewReminder?: string): Route {
  const destination = destinations.find(item => item.href === hash) ?? (Object.hasOwn(aliases, hash) ? aliases[hash] : undefined);
  if (destination) return { view: destination };

  if (hash.startsWith(dayNotes.href + '/')) {
    const date = hash.slice(dayNotes.href.length + 1);
    return validDate(date) ? { view: dayNotes, localDate: date } : { view: dayNotes };
  }
  if (hash.startsWith(reminders.href + '/')) {
    const encoded = hash.slice(reminders.href.length + 1);
    try {
      const id = decodeURIComponent(encoded);
      if (!encoded.includes('/') && validReminderLinkId(id)) return { view: reminders, reminderPublicId: id };
    } catch {
      // An incomplete percent escape cannot identify a reminder.
    }
    return { view: reminders };
  }
  const match = /^#\/tasks\/([^/]+)$/.exec(hash);
  if (match) {
    try {
      const view = destinations.find(item => item.id === taskView) ?? inbox;
      const localDate = view === dayNotes && taskViewDate && validDate(taskViewDate) ? taskViewDate : undefined;
      const reminderPublicId = view === reminders && validReminderLinkId(taskViewReminder) ? taskViewReminder : undefined;
      return { view, publicId: decodeURIComponent(match[1]), localDate, reminderPublicId };
    } catch {
      // Invalid percent encoding falls back to the board.
    }
  }
  return { view: board };
}

export function routeHref(route: Route) {
  if (route.publicId !== undefined) return taskHref(route.publicId);
  if (route.reminderPublicId !== undefined) return reminderHref(route.reminderPublicId);
  return route.localDate ? dayNoteHref(route.localDate) : route.view.href;
}
