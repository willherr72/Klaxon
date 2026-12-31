import { makeFunctionReference } from 'convex/server';
import type { Page } from './watch-pages';

export const workLabels = {
  running: 'Running', waiting: 'Waiting', needs_input: 'Needs input', completed: 'Ready for review',
  failed: 'Run failed', stopped: 'Stopped', idle: 'Idle',
};
type State = keyof typeof workLabels;
type Observation = { state: State; sourceUpdatedAt: number };
export type Work = Partial<Observation> & { checkedAt?: number; unavailableAt?: number };
export type TrackedLink = {
  publicId: string; revision: number; canonicalUrl: string; previousAttempt: number | null; last?: Observation | null;
};
type Report = { publicId: string; expectedRevision: number; previousAttempt: number | null; observation: Observation | null };
export const tracked = makeFunctionReference<'query', { workspaceId: string;
  paginationOpts: { cursor: string | null; numItems: number; id: number } }, Page<TrackedLink>>('links:tracked');
export const observe = makeFunctionReference<'mutation', Report & { workspaceId: string }, null>('links:observe');

const interval = 120_000;
export const staleAfter = 5 * 60_000;

// A live subscription provides the current assignment set. One loop per
// workspace serializes CLI calls, even when a write updates that subscription.
export function createWorkTracker(
  read: (url: string) => Promise<{ state: State; updatedAt: string }>,
  report: (value: Report) => Promise<unknown>,
) {
  let rows: TrackedLink[] = [];
  const next = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let busy = false;
  const key = (row: TrackedLink) => JSON.stringify([row.publicId, row.revision]);

  async function run() {
    if (busy || !active) return;
    busy = true;
    clearTimeout(timer);
    try {
      while (active && rows.length) {
        const now = Date.now();
        const row = rows.reduce((first, item) =>
          (next.get(key(item)) ?? 0) < (next.get(key(first)) ?? 0) ? item : first);
        const due = next.get(key(row)) ?? 0;
        if (due > now) {
          timer = setTimeout(run, Math.min(interval, due - now));
          return;
        }
        let observation: Observation | null = null;
        try {
          const value = await read(row.canonicalUrl);
          const sourceUpdatedAt = Date.parse(value.updatedAt);
          if (Number.isSafeInteger(sourceUpdatedAt) && Object.hasOwn(workLabels, value.state)) {
            observation = { state: value.state, sourceUpdatedAt };
          }
        } catch (error) {
          if (error === 'remote') continue; // Leave another machine's status alone.
        } finally {
          next.set(key(row), Date.now() + interval);
        }
        if (!active || !rows.some(item => key(item) === key(row) && item.previousAttempt === row.previousAttempt)) continue;
        // Repeated failures keep the original outage time. A healthy but
        // unchanged session needs only one confirmation every four minutes.
        if (!observation && row.last === null) continue;
        if (observation && row.last?.state === observation.state &&
          row.last.sourceUpdatedAt === observation.sourceUpdatedAt && row.previousAttempt !== null &&
          now >= row.previousAttempt && now - row.previousAttempt < 2 * interval) continue;
        try {
          await report({ publicId: row.publicId, expectedRevision: row.revision,
            previousAttempt: row.previousAttempt, observation });
        } catch {
          // Re-read on the next pass. An older observation must never be replayed.
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    update(value: TrackedLink[]) {
      rows = value;
      const keys = new Set(rows.map(key));
      for (const id of next.keys()) if (!keys.has(id)) next.delete(id);
      return run();
    },
    stop() {
      active = false;
      clearTimeout(timer);
    },
  };
}
