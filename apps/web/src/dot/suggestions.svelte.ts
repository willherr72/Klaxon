import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import type { PlanPreview } from '../calendar/calendar-contract';

type NamedTask = { taskPublicId: string; taskTitle: string };
type Placement = PlanPreview['placements'][number] & NamedTask;
export type Proposal = Omit<PlanPreview, 'placements' | 'unscheduled'> & {
  agentLabel: string;
  reason: string;
  placements: Placement[];
  unscheduled: (PlanPreview['unscheduled'][number] & NamedTask)[];
  focusTasks: NamedTask[];
  confirmedTasks?: NamedTask[];
  briefing?: string;
  previousBriefing?: string;
  carryForwards?: (NamedTask & { expectedRevision: number; fromDate: string; toDate: string })[];
};
type Deadline = { kind: 'date'; date: string } | { kind: 'instant'; at: number; timezone?: string };
type Item = { taskPublicId: string; title: string | null; status: string | null; plannedDate: string | null;
  before: Deadline | null; after: Deadline | null; signals: string[]; recommended: boolean; stale: boolean };
export type DeadlineProposal = { publicId: string; revision: number; reason: string; createdAt: number; expiresAt: number; timezone: string;
  agentLabel: string; items: Item[] };

const plansQuery = makeFunctionReference<'query', { workspaceId: string }, Proposal[]>('agentPlans:pending');
const deadlineQuery = makeFunctionReference<'query', { workspaceId: string }, DeadlineProposal[]>('deadlineProposals:pending');

type Source = { client: ConvexClient; workspaceId: string };

/** The shell, Board, Settings and Dot all count decisions, not individual changes.
 * Convex shares each live subscription across listeners. A failed or missing read isn't an empty queue. */
export function suggestions(source: () => Source | undefined, onError?: (reason: unknown) => void) {
  let plans = $state.raw<Proposal[]>();
  let deadlines = $state.raw<DeadlineProposal[]>();
  let plansFailed = $state(false);
  let deadlinesFailed = $state(false);
  let refresh = $state(0);
  let now = $state(Date.now());

  function updateClock() { now = Date.now(); }
  $effect(() => {
    const active = source();
    const generation = refresh;
    plans = deadlines = undefined;
    plansFailed = deadlinesFailed = false;
    if (!active) return;
    let subscribed = true;
    const current = () => subscribed && refresh === generation;
    const { client, workspaceId } = active;
    const stopPlans = client.onUpdate(plansQuery, { workspaceId }, rows => {
      if (!current()) return;
      updateClock();
      plans = rows;
      plansFailed = false;
    }, reason => {
      if (!current()) return;
      plans = undefined;
      plansFailed = true;
      onError?.(reason);
    });
    const stopDeadlines = client.onUpdate(deadlineQuery, { workspaceId }, rows => {
      if (!current()) return;
      updateClock();
      deadlines = rows;
      deadlinesFailed = false;
    }, reason => {
      if (!current()) return;
      deadlines = undefined;
      deadlinesFailed = true;
      onError?.(reason);
    });
    document.addEventListener('visibilitychange', updateClock);
    window.addEventListener('pageshow', updateClock);
    window.addEventListener('focus', updateClock);
    return () => {
      subscribed = false;
      stopPlans();
      stopDeadlines();
      document.removeEventListener('visibilitychange', updateClock);
      window.removeEventListener('pageshow', updateClock);
      window.removeEventListener('focus', updateClock);
    };
  });

  // Expiry by itself doesn't change the server rows or wake a live query.
  $effect(() => {
    const next = [...(plans ?? []), ...(deadlines ?? [])].reduce((at, row) =>
      row.expiresAt > now ? Math.min(at, row.expiresAt) : at, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(updateClock, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  });

  const activeDeadlines = $derived(deadlines?.filter(row => row.expiresAt > now));
  function count(visible = plans) {
    if (!visible || !activeDeadlines) return undefined;
    return visible.filter(row => row.expiresAt > now).length + activeDeadlines.length;
  }
  return {
    get now() { return now; },
    get plans() { return plans; },
    get deadlines() { return activeDeadlines; },
    get plansFailed() { return plansFailed; },
    get deadlinesFailed() { return deadlinesFailed; },
    count, updateClock, reload: () => { refresh++; },
  };
}

export function expires(row: { expiresAt: number; timezone: string }) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: row.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(row.expiresAt);
}
