import type { TaskTimeline } from '../../../backend/convex/model/taskTimeline';
import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import type { Task, TaskSource, TaskStatus } from '../contracts';
import type { Page } from '../watch-pages';

export type DetailProps = {
  client: ConvexClient;
  workspaceId: string;
  publicId: string;
  connectionCount: number | undefined;
  disabled?: boolean;
  showWorkstreams?: boolean;
  onClose: () => void;
  taskLink?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onUnauthenticated?: () => void;
};

export const priorities = {
  none: 'None', low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent',
} as const;
export type Priority = keyof typeof priorities;
export const repeatOptions = { '': 'No repeat', daily: 'Daily', weekly: 'Weekly' } as const;
export type Deadline =
  | { kind: 'date'; date: string }
  | { kind: 'instant'; at: number; timezone?: string };

export type TaskDetail = Task & {
  _id: string;
  priority: Priority;
  rank: number;
  description?: string;
  plannedDate?: string;
  repeat?: 'daily' | 'weekly';
  repeatSuccessorPublicId?: string;
  deadline?: Deadline;
  estimateMinutes?: number;
  waitingReason?: string;
  waitingPerson?: string;
  followUpDate?: string;
  projectId?: string;
  timeline?: TaskTimeline;
  workstream?: string;
  projectWorkstreams?: string[];
  projectArchived?: boolean;
  laneId?: string;
  tags?: string[];
};
export type Step = { publicId: string; title: string; rank: number; completed: boolean; revision: number };
export type Project = { _id: string; name: string; archivedAt?: number; workstreams?: string[] };

type TaskCorePatch = Partial<Pick<TaskDetail, 'title' | 'priority' | 'rank'>>;
type TaskOptionalKey = 'description' | 'plannedDate' | 'repeat' | 'deadline' | 'estimateMinutes'
  | 'waitingReason' | 'waitingPerson' | 'followUpDate' | 'projectId' | 'laneId' | 'workstream' | 'timeline' | 'tags';
export type DetailPatch = TaskCorePatch & {
  [Key in TaskOptionalKey]?: NonNullable<TaskDetail[Key]> | null;
} & { status?: Exclude<TaskStatus, 'archived'> };

export type Lifecycle = 'task.archive' | 'task.reopen' | 'task.restore';
type RevisedTarget = { publicId: string; expectedRevision: number };
export type DetailCommand =
  | (RevisedTarget & { kind: 'task.update'; patch: DetailPatch })
  | (RevisedTarget & { kind: Lifecycle })
  | { kind: 'step.create'; publicId: string; taskId: string; title: string }
  | (RevisedTarget & { kind: 'step.move'; taskId: string; direction: 'up' | 'down';
    neighborPublicId: string; expectedNeighborRevision: number })
  | (RevisedTarget & { kind: 'step.update'; patch: Partial<Pick<Step, 'title' | 'rank' | 'completed'>> })
  | (RevisedTarget & { kind: 'step.delete' });
export type DetailOperation = { workspaceId: string; operationId: string; command: DetailCommand };
type WorkspaceArgs = { workspaceId: string };
type PageArgs = WorkspaceArgs & { paginationOpts: { cursor: string | null; numItems: number; id?: number } };

export const detailPageSize = 25;
export function canEditRepeat(task: TaskDetail) {
  return task.source?.kind !== 'integration' && task.status !== 'done' && task.status !== 'archived'
    && !task.repeatSuccessorPublicId;
}

export const detailApi = {
  task: makeFunctionReference<'query', WorkspaceArgs & { publicId: string; includeProjectWorkstreams?: boolean }, TaskDetail | null>('tasks:get'),
  steps: makeFunctionReference<'query', PageArgs & { taskId: string },
    Page<Step> & { pageStatus?: 'SplitRecommended' | 'SplitRequired' | null }>('steps:list'),
  projects: makeFunctionReference<'query', PageArgs, Page<Project>>('projects:list'),
  apply: makeFunctionReference<'mutation', DetailOperation, {
    workspacePublicId: string; targetPublicId: string; revision: number; activityEventId: string;
  }>('tasks:apply'),
};

export function sourceLabel(source: TaskSource | undefined) {
  if (!source) return 'Source unavailable';
  switch (source.kind) {
    case 'manual': return 'Manual entry';
    case 'capture': return 'Capture';
    case 'integration': return 'Integration';
    case 'agent': return 'Agent';
    case 'legacy': return source.externalId ? `${source.source} (${source.externalId})` : source.source;
  }
}
