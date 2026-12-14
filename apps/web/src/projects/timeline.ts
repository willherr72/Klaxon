import { addDays, localDate } from '../overview/queries';
import { workstreamOf } from './workstreams';
import type { Lane, ProjectTask } from './contracts';

export type TimelineTask = ProjectTask & {
  _id?: string;
  plannedDate?: string;
  deadline?: { kind: 'date'; date: string } | { kind: 'instant'; at: number; timezone?: string };
};
export type SourceDate = { date: string; issue?: string; stale: boolean };
type Mark = { kind: 'plan' | 'due' | 'linear' | 'range' | 'start' | 'end'; date: string; end?: string; label: string };
export type TimelineRow = {
  task: TimelineTask; group: string; marks: Mark[]; after: string[]; milestone?: Mark; warning?: string;
};

// Calendar math uses noon UTC as a day index only. Never feed a date-only deadline to a local time formatter.
const noon = (date: string) => new Date(date + 'T12:00:00Z');
const short = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
export const day = (date: string) => short.format(noon(date));
export const monday = (date: string) => addDays(date, -((noon(date).getUTCDay() + 6) % 7));
export const daysBetween = (a: string, b: string) => (noon(b).getTime() - noon(a).getTime()) / 86_400_000;

function valid(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(noon(date).getTime()) && addDays(date, 0) === date;
}

export function timelineRows(tasks: TimelineTask[], lanes: Lane[], timezone: string,
  sources: ReadonlyMap<string, SourceDate[]>, all: TimelineTask[], workstreams: string[]): TimelineRow[] {
  const names = new Map(all.map(task => [task.publicId, task.title]));
  const laneNames = new Map(lanes.map(lane => [lane._id, lane.name]));
  return tasks.map(task => {
    const tags = task.tags ?? [];
    const values = (prefix: string) => tags.filter(tag => tag.toLowerCase().startsWith(prefix))
      .map(tag => tag.slice(prefix.length).trim()).filter(Boolean);
    const group = workstreamOf(task, workstreams) || (task.laneId ? laneNames.get(task.laneId) ?? 'Other lanes' : 'Unassigned');
    const after = values('depends-on:').filter(id => id !== task.publicId).map(id => names.get(id) ?? 'Task outside this selection');
    const marks: Mark[] = [];
    let warning: string | undefined;
    if (task.plannedDate) marks.push({ kind: 'plan', date: task.plannedDate, label: 'Planned ' + day(task.plannedDate) });
    const due = task.deadline;
    if (due?.kind === 'date') marks.push({ kind: 'due', date: due.date, label: 'Due ' + day(due.date) });
    if (due?.kind === 'instant') {
      // Keep the deadline's own recorded zone. Only an unzoned instant uses the workspace zone.
      const zone = due.timezone || timezone;
      if (zone) {
        const date = localDate(due.at, zone);
        const clock = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
        if (valid(date)) marks.push({ kind: 'due', date, label: 'Due ' + day(date) + ', ' + clock.format(due.at) });
        else warning = 'Timed deadline outside calendar range';
      } else warning = 'Timed deadline needs a time zone';
    }
    const starts = values('start:');
    const ends = values('end:');
    const [start] = starts;
    // Only an explicit reference can use the current deadline as the end of a span.
    // A planned day is never a start, and clearing the deadline leaves no stale copy.
    const useDue = ends[0]?.toLowerCase() === 'due';
    const end = useDue ? marks.find(mark => mark.kind === 'due')?.date : ends[0];
    if (starts.length > 1 || ends.length > 1 || (start && !valid(start)) || (end && !valid(end)) || (start && end && start > end)) {
      warning = 'Check schedule dates';
    } else if (start && end) {
      marks.push({ kind: 'range', date: start, end, label: useDue ? 'Starts ' + day(start) : day(start) + ' – ' + day(end) });
    } else if (start) marks.push({ kind: 'start', date: start, label: 'Starts ' + day(start) });
    else if (end && !useDue) marks.push({ kind: 'end', date: end, label: 'Ends ' + day(end) });

    for (const source of task.source?.kind === 'integration' ? sources.get(task.publicId) ?? [] : []) {
      if (valid(source.date)) marks.push({ kind: 'linear', date: source.date,
        label: ['Linear', source.issue, day(source.date), source.stale ? '(last synced)' : ''].filter(Boolean).join(' ') });
    }
    const milestone = tags.some(tag => tag.toLowerCase() === 'milestone')
      ? marks.find(mark => mark.kind === 'due') ?? marks.find(mark => mark.kind === 'linear' || mark.kind === 'end' || mark.kind === 'range')
      : undefined;
    marks.sort((a, b) => a.date.localeCompare(b.date));
    return { task, group, marks, after, milestone, warning };
  });
}
