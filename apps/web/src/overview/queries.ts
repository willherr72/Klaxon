import { makeFunctionReference } from 'convex/server';
import type { Task, TaskPage } from '../contracts';
import type { Event as CalendarEvent } from '../calendar/calendar-contract';

export type View = 'today' | 'upcoming' | 'waiting';
type AgendaTask = Task & {
  estimateMinutes?: number; priority?: 'none' | 'low' | 'normal' | 'high' | 'urgent'; waitingPerson?: string; waitingReason?: string; followUpDate?: string; plannedDate?: string;
  deadline?: { kind: 'instant'; at: number } | { kind: 'date'; date: string };
};
type Section = { items: AgendaTask[]; partial: boolean };
export const sections = {
  focus: 'Focus', overdue: 'Overdue', dueToday: 'Due today', followUps: 'Follow up',
  planned: 'Planned for today', earlierPlanned: 'Planned earlier', unplanned: 'Unplanned',
} as const;
export const sectionKeys = Object.keys(sections) as (keyof typeof sections)[];
export type Today = Record<Exclude<keyof typeof sections, 'earlierPlanned'>, Section> & {
  earlierPlanned?: Section & { nextCursor?: string | null };
  briefing?: string;
  needsReplan: boolean;
  reviewTasks?: { items: Pick<Task, 'publicId' | 'title'>[]; partial: boolean };
  nextDeadlineAt?: number;
};
type UpcomingItem = { date: string; at?: number; publicId: string; title: string } & (
  { kind: 'deadline' | 'planned' | 'follow_up' } | { kind: 'reminder'; dormant?: boolean }
);
export type Upcoming = { items: UpcomingItem[]; nextCursor: string | null };
export type UnplannedCommitments = {
  items: { publicId: string; title: string; status: 'ready' | 'in_progress' }[];
  nextCursor: string | null;
};
type Interval = { publicId: string; startAt: number; endAt: number; title?: string };
export type Schedule = { blocks: (Interval & { taskPublicId?: string; taskTitle?: string })[]; events: (Interval & Pick<CalendarEvent, 'allDay' | 'availability'>)[]; outlookMayBeStale?: boolean };
export type Waiting = Omit<TaskPage, 'page'> & { page: AgendaTask[] };
type Workspace = { workspaceId: string };
type Day = Workspace & { localDate: string; timezone: string };
export const queries = {
  preferences: makeFunctionReference<'query', Workspace, {timezone: string}>('planning:getPreferences'),
  today: makeFunctionReference<'query', Day & { asOf: number; earlierCursor?: string }, Today>('agenda:today'),
  schedule: makeFunctionReference<'query', Day & {view: 'day'}, Schedule>('calendar:list'),
  upcoming: makeFunctionReference<'query', Workspace & {from: string; timezone: string; cursor: string | null}, Upcoming>('agenda:upcomingPage'),
  unplanned: makeFunctionReference<'query', Workspace & {cursor: string | null}, UnplannedCommitments>('agenda:unplannedCommitments'),
  waiting: makeFunctionReference<'query', Workspace & {filter: {kind: 'rankedStatus'; status: 'waiting'}; paginationOpts: {cursor: string | null; numItems: number}}, Waiting>('tasks:list'),
};

export function localDate(timestamp: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(timestamp);
  const part = (key: string) => parts.find(p => p.type === key)?.value;
  return [part('year'), part('month'), part('day')].join('-');
}

export function addDays(day: string, count: number) {
  const value = new Date(day + 'T12:00:00Z');
  value.setUTCDate(value.getUTCDate() + count);
  return value.toISOString().slice(0, 10);
}
