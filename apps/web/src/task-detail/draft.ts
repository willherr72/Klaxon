import { isPlanningTag, isTimelineTag, readTimeline, schedule } from '../../../backend/convex/model/taskTimeline';
import { taskStatuses } from '../contracts';
import { canEditRepeat, priorities, repeatOptions, type Deadline, type DetailPatch, type TaskDetail } from './detail-contract';

export const estimateLimit = 525_600;
export const rankLimit = Number.MAX_SAFE_INTEGER;

/** This device's time zone, which deadlines are shown and entered in. */
export function deviceTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** An instant as this device's wall time, in the form a datetime-local field shows: YYYY-MM-DDTHH:MM. */
export function localDateTime(at: number) {
  const time = new Date(at);
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const year = time.getFullYear();
  const yearText = year >= 0 && year <= 9999 ? pad(year, 4) : (year < 0 ? '-' : '+') + pad(Math.abs(year), 6);
  return `${yearText}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}T${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

export function taskDraft(task: TaskDetail) {
  const { deadline } = task;
  const timeline = readTimeline(task);
  return {
    title: task.title, status: task.status, description: task.description ?? '', priority: task.priority,
    rank: String(task.rank), plannedDate: task.plannedDate ?? '', repeat: task.repeat ?? '', deadlineType: deadline?.kind ?? 'none',
    deadlineDate: deadline?.kind === 'date' ? deadline.date : '',
    // Shown and typed in this device's time; the saved instant does not change unless the time is edited.
    deadlineTime: deadline?.kind === 'instant' ? localDateTime(deadline.at) : '',
    deadlineTimezone: deadline?.kind === 'instant' ? deadline.timezone ?? '' : '',
    estimateMinutes: task.estimateMinutes === undefined ? '' : String(task.estimateMinutes),
    waitingPerson: task.waitingPerson ?? '', waitingReason: task.waitingReason ?? '',
    followUpDate: task.followUpDate ?? '', projectId: task.projectId ?? '', workstream: task.workstream ?? '',
    timelineStart: timeline.start ?? '', timelineEnd: timeline.end ?? '', milestone: timeline.milestone,
    dependsOn: timeline.dependsOn.join('\n'),
    // One tag per line, so the draft compares like every other field.
    tags: (task.tags ?? []).filter(tag => !isTimelineTag(tag)).join('\n'),
  } as const;
}

export type TaskDraft = { -readonly [Key in keyof ReturnType<typeof taskDraft>]: ReturnType<typeof taskDraft>[Key] };
const deadlineFields = ['deadlineType', 'deadlineDate', 'deadlineTime', 'deadlineTimezone'] as const;
const descriptions = {
  title: 'Title', status: 'Status', description: 'Description / notes', priority: 'Priority', rank: 'Rank',
  plannedDate: 'Planned date', repeat: 'Repeat', deadlineType: 'Deadline', estimateMinutes: 'Estimate (minutes)',
  waitingPerson: 'Waiting for', waitingReason: 'Waiting reason', followUpDate: 'Follow-up date', projectId: 'Project', workstream: 'Workstream',
  tags: 'Tags', timelineStart: 'Timeline start', timelineEnd: 'Timeline end', milestone: 'Milestone', dependsOn: 'Dependencies',
} as const;
type DraftField = keyof typeof descriptions;
const draftFields = Object.keys(descriptions) as DraftField[];

function fieldChanged(field: DraftField, first: TaskDraft, second: TaskDraft) {
  if (field !== 'deadlineType') return first[field] !== second[field];
  if (first.deadlineType !== second.deadlineType) return true;
  if (first.deadlineType === 'date') return first.deadlineDate !== second.deadlineDate;
  return first.deadlineType === 'instant' && first.deadlineTime !== second.deadlineTime;
}

/** Fields whose text differs from the saved task, including ones that only differ in how they were typed. */
function changedFields(task: TaskDetail, draft: TaskDraft) {
  const base = taskDraft(task);
  return draftFields.filter(field => fieldChanged(field, base, draft));
}

/** True when saving the draft would send something, or cannot because a field is invalid. */
export function isTaskDirty(task: TaskDetail, draft: TaskDraft) {
  return changedFields(task, draft).some(field => fieldEdited(field, task, draft));
}

/** The draft's tags, each once (without regard to case), in the order chosen. */
export function draftTags(draft: Pick<TaskDraft, 'tags'>) {
  const seen = new Set<string>();
  return draft.tags.split('\n').map(tag => tag.replace(/\s+/g, ' ').trim()).filter(tag => {
    const key = tag.toLocaleLowerCase('en-US');
    if (!tag || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function requiredTitle(title: string) {
  const value = title.trim();
  if (!value) throw new Error('Enter a task title.');
  return value;
}

function calendarDate(value: string, label: string) {
  if (!value) return null;
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00.000Z') : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw new Error(`Enter a valid ${label.toLowerCase()}.`);
  }
  return value;
}

function editedDeadline(draft: TaskDraft): Deadline | null {
  if (draft.deadlineType === 'none') return null;
  if (draft.deadlineType === 'date') {
    const date = calendarDate(draft.deadlineDate, 'deadline date');
    if (!date) throw new Error('Enter a deadline date.');
    return { kind: 'date', date };
  }
  const time = draft.deadlineTime;
  // A wall time without an offset is read in this device's time zone.
  const at = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(time)
    ? Date.parse(time) : NaN;
  // Date.parse accepts some out-of-range calendar values by rolling them into the next day.
  if (!Number.isFinite(at) || localDateTime(at) !== time.slice(0, time.indexOf('T') + 6)) {
    throw new Error('Enter a valid deadline time.');
  }
  return { kind: 'instant', at, timezone: deviceTimezone() };
}

function sameDeadline(first: Deadline | null | undefined, second: Deadline | null | undefined) {
  if (!first || !second) return !first && !second;
  if (first.kind === 'date') return second.kind === 'date' && first.date === second.date;
  return second.kind === 'instant' && first.at === second.at && first.timezone === second.timezone;
}

/** What saving one field sends: nothing when it only differs from the task in how it was typed. Throws when it is invalid. */
function fieldPatch(field: DraftField, task: TaskDetail, draft: TaskDraft): DetailPatch {
  switch (field) {
    case 'title': {
      const title = requiredTitle(draft.title);
      return title === task.title ? {} : { title };
    }
    case 'status':
      return draft.status === 'archived' ? {} : { status: draft.status };
    case 'rank': {
      const rank = Number(draft.rank);
      if (draft.rank === '' || !Number.isFinite(rank) || Math.abs(rank) > rankLimit) {
        throw new Error('Enter a valid rank.');
      }
      return rank === task.rank ? {} : { rank };
    }
    case 'estimateMinutes': {
      const minutes = draft.estimateMinutes === '' ? null : Number(draft.estimateMinutes);
      if (minutes !== null && (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > estimateLimit)) {
        throw new Error('Enter an estimate between 0 and 525,600 whole minutes.');
      }
      return minutes === (task.estimateMinutes ?? null) ? {} : { estimateMinutes: minutes };
    }
    case 'deadlineType': {
      // A browser reports a whole-minute time without seconds and a time zone may carry a stray space: compare what would be stored.
      const deadline = editedDeadline(draft);
      return sameDeadline(deadline, task.deadline) ? {} : { deadline };
    }
    case 'plannedDate':
      return { plannedDate: calendarDate(draft.plannedDate, descriptions.plannedDate) };
    case 'followUpDate':
      return { followUpDate: calendarDate(draft.followUpDate, descriptions.followUpDate) };
    case 'repeat':
      return { repeat: draft.repeat || null };
    case 'projectId':
      // Assignments to project-specific lanes are invalid under a different project.
      return { projectId: draft.projectId || null, ...(task.laneId ? { laneId: null } : {}) };
    case 'workstream':
      return { workstream: draft.workstream || null };
    case 'description':
      return { description: draft.description || null };
    case 'waitingPerson':
      return { waitingPerson: draft.waitingPerson || null };
    case 'waitingReason':
      return { waitingReason: draft.waitingReason || null };
    case 'priority':
      return { priority: draft.priority };
    case 'timelineStart':
    case 'timelineEnd':
    case 'milestone':
    case 'dependsOn': {
      const start = calendarDate(draft.timelineStart, 'start date') ?? undefined;
      const end = draft.timelineEnd === 'due' ? 'due' : calendarDate(draft.timelineEnd, 'end date') ?? undefined;
      const original = readTimeline(task);
      if (original.multipleStarts && !start) throw new Error('Choose a start date to replace the conflicting dates.');
      if (original.multipleEnds && !end) throw new Error('Choose an end date to replace the conflicting dates.');
      if (start && end && end !== 'due' && start > end) throw new Error('End date must be on or after the start date.');
      const dependsOn = draft.dependsOn.split('\n').filter(Boolean);
      return { timeline: schedule({ start, end, milestone: draft.milestone, dependsOn }) ?? null };
    }
    case 'tags': {
      const tags = draftTags(draft);
      const saved = (task.tags ?? []).filter(tag => !isTimelineTag(tag));
      return tags.length === saved.length && tags.every((tag, index) => tag === saved[index]) ? {} : { tags: tags.length ? tags : null };
    }
  }
}

/** A field the owner really changed: saving it would send something, or it is invalid. */
function fieldEdited(field: DraftField, task: TaskDetail, draft: TaskDraft) {
  try {
    return Object.keys(fieldPatch(field, task, draft)).length > 0;
  } catch {
    return true;
  }
}

export function taskPatch(task: TaskDetail, draft: TaskDraft): DetailPatch {
  const patch: DetailPatch = {};
  for (const field of changedFields(task, draft)) Object.assign(patch, fieldPatch(field, task, draft));
  // Keep legacy schedules through unrelated edits. The first schedule edit retires the old tokens atomically.
  if ('tags' in patch && !('timeline' in patch)) {
    const legacy = task.tags?.filter(isTimelineTag);
    if (legacy?.length) patch.tags = [...patch.tags ?? [], ...legacy];
  }
  // Edits save by themselves, so the rule the planned-date field used to enforce on submit is checked here.
  if (draft.repeat && !draft.plannedDate && ('repeat' in patch || 'plannedDate' in patch)) {
    throw new Error('A repeating task needs a planned date.');
  }
  return patch;
}

/**
 * True when the only pending change is a deadline type that was just chosen and has no value yet.
 * Nothing can be saved, but nothing is wrong either: the owner has not typed the date.
 */
export function awaitingDeadline(task: TaskDetail, draft: TaskDraft) {
  if (draft.deadlineType === (task.deadline?.kind ?? 'none')) return false;
  if (draft.deadlineType === 'none' || (draft.deadlineType === 'date' ? draft.deadlineDate : draft.deadlineTime)) return false;
  return changedFields(task, draft).every(field => field === 'deadlineType' || !fieldEdited(field, task, draft));
}

/** The task as a save of `patch` leaves it, for comparing what was typed since with what the server holds now. */
export function savedTask(task: TaskDetail, patch: DetailPatch, revision: number): TaskDetail {
  const saved: Record<string, unknown> = { ...task, revision };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete saved[key];
    else saved[key] = value;
  }
  if ('timeline' in patch && Array.isArray(saved.tags)) saved.tags = saved.tags.filter(tag => !isTimelineTag(tag));
  if ('projectId' in patch) {
    delete saved.projectWorkstreams;
    delete saved.projectArchived;
  }
  return saved as TaskDetail;
}

function fieldText(field: DraftField, draft: TaskDraft, projectName: (id: string) => string) {
  switch (field) {
    case 'deadlineType':
      if (draft.deadlineType === 'instant') {
        return draft.deadlineTime.replace('T', ' ');
      }
      return draft.deadlineType === 'date' ? draft.deadlineDate : '';
    case 'status': return taskStatuses[draft.status];
    case 'priority': return priorities[draft.priority];
    case 'repeat': return repeatOptions[draft.repeat];
    case 'projectId': return draft.projectId ? projectName(draft.projectId) : '';
    case 'milestone': return draft.milestone ? 'Yes' : 'No';
    case 'dependsOn': return draft.dependsOn ? draft.dependsOn.split('\n').length + ' linked' : 'None';
    case 'timelineEnd': return draft.timelineEnd === 'due' ? 'Due date' : draft.timelineEnd;
    case 'tags': return draftTags(draft).filter(tag => !isPlanningTag(tag)).join(', ');
    default: return draft[field];
  }
}

export function reviewTaskChanges(
  base: TaskDetail, draft: TaskDraft, latest: TaskDetail, projectName: (id: string) => string,
) {
  const before = taskDraft(base);
  const server = taskDraft(latest);
  return changedFields(base, draft)
    .filter(field => fieldEdited(field, base, draft) && fieldChanged(field, before, server) && fieldChanged(field, draft, server))
    .map(field => ({
      field: descriptions[field], latest: fieldText(field, server, projectName), mine: fieldText(field, draft, projectName),
    }));
}

/**
 * Move the draft onto a newer copy of the task. A field the owner really changed is carried forward. A field that
 * only differs in how it was typed (a trailing space, a time without seconds) keeps its typed form unless the newer
 * copy changed that field, so an edit made elsewhere is never overwritten by text that had nothing left to save.
 */
export function rebaseTaskDraft(base: TaskDetail, draft: TaskDraft, latest: TaskDetail): TaskDraft {
  const before = taskDraft(base);
  const server = taskDraft(latest);
  const carried = changedFields(base, draft)
    .filter(field => fieldEdited(field, base, draft) || !fieldChanged(field, before, server))
    .filter(field => field !== 'repeat' || canEditRepeat(latest))
    .flatMap(field => field === 'deadlineType' ? deadlineFields : [field]);
  const rebased: TaskDraft = Object.assign(taskDraft(latest), Object.fromEntries(carried.map(field => [field, draft[field]])));
  // A concurrent project move must never carry an assignment into the other project.
  if (rebased.projectId !== draft.projectId) rebased.workstream = server.workstream;
  else if (rebased.projectId !== server.projectId) rebased.workstream = draft.workstream;
  return rebased;
}
