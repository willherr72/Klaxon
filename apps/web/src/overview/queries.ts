import { makeFunctionReference } from 'convex/server';
import type { Task, TaskPage } from '../contracts';
import type { Event as CalendarEvent } from '../calendar/calendar-contract';
import type { TaskOrigin } from '../ui/task-origin';

export type View = 'today' | 'upcoming' | 'waiting';
type AgendaTask = Task & {
  estimateMinutes?: number; priority?: 'none' | 'low' | 'normal' | 'high' | 'urgent'; waitingPerson?: string; waitingReason?: string; followUpDate?: string; plannedDate?: string;
  deadline?: { kind: 'instant'; at: number } | { kind: 'date'; date: string };
  projectId?: string; origin?: TaskOrigin; originProvider?: string; repeats?: true;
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
  /** Tasks finished from this day's plan. Older backends omit it. */
  completed?: Section;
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
export type Schedule = { blocks: (Interval & { taskPublicId?: string; taskTitle?: string })[]; events: (Interval & Pick<CalendarEvent, 'allDay' | 'availability'> & { provider?: string })[]; outlookMayBeStale?: boolean };
export type Waiting = Omit<TaskPage, 'page'> & { page: AgendaTask[] };
type Workspace = { workspaceId: string };
type Day = Workspace & { localDate: string; timezone: string };
export type NavCounts = { inbox: { count: number; partial: boolean }; waiting: { count: number; partial: boolean } };
export type ProjectSummary = { _id: string; publicId: string; name: string };
export type ActivityEntry = { eventId: string; actor: string; origin: string; action: string; createdAt: number; reason?: string;
  targetKind: string; targetPublicId: string };
export const queries = {
  preferences: makeFunctionReference<'query', Workspace, {timezone: string; publicId?: string | null; revision?: number}>('planning:getPreferences'),
  today: makeFunctionReference<'query', Day & { asOf: number; earlierCursor?: string }, Today>('agenda:today'),
  schedule: makeFunctionReference<'query', Day & {view: 'day'}, Schedule>('calendar:list'),
  upcoming: makeFunctionReference<'query', Workspace & {from: string; timezone: string; cursor: string | null}, Upcoming>('agenda:upcomingPage'),
  unplanned: makeFunctionReference<'query', Workspace & {cursor: string | null}, UnplannedCommitments>('agenda:unplannedCommitments'),
  navCounts: makeFunctionReference<'query', Workspace, NavCounts>('agenda:navCounts'),
  projects: makeFunctionReference<'query', Workspace & {paginationOpts: {cursor: string | null; numItems: number}},
    {page: ProjectSummary[]; isDone: boolean; continueCursor: string}>('projects:list'),
  activity: makeFunctionReference<'query', Workspace & {paginationOpts: {cursor: string | null; numItems: number}},
    {page: ActivityEntry[]; isDone: boolean; continueCursor: string}>('activity:list'),
  undo: makeFunctionReference<'mutation', Workspace & {eventId: string; expectedRevision: number; operationId: string},
    {revision: number}>('activity:undo'),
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
