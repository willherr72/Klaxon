import { makeFunctionReference } from 'convex/server';
import type { Page } from './watch-pages';

export const workLabels = {
  running: 'Running', waiting: 'Waiting', needs_input: 'Needs input', completed: 'Ready for review',
  failed: 'Run failed', stopped: 'Stopped', idle: 'Idle',
};
type State = keyof typeof workLabels;
export type CaptainQuestion = { id: string; text: string; choices: string[] };
export type CaptainReply = { choice: string; state: 'queued' | 'sending' | 'sent' | 'uncertain' };
type Observation = { state: State; sourceUpdatedAt: number; question?: CaptainQuestion };
export type Work = Partial<Observation> & { checkedAt?: number; unavailableAt?: number; reply?: CaptainReply };
export type Thread = { runKey?: string; captainQuestions?: true; publicId: string; revision: number; canonicalUrl: string };
export type TrackedLink = Thread & {
  previousAttempt: number | null; last?: Observation | null; reply?: CaptainReply;
};
type Report = { runKey?: string; newRun?: true; publicId: string; expectedRevision: number; previousAttempt: number | null; observation: Observation | null };
export const tracked = makeFunctionReference<'query', { workspaceId: string;
  paginationOpts: { cursor: string | null; numItems: number; id: number } }, Page<Thread>>('links:tracked');
export const observe = makeFunctionReference<'mutation', Report & { workspaceId: string }, null>('links:observe');

const interval = 120_000;
const resumeInterval = 300_000;
export const staleAfter = 5 * 60_000;

// A live subscription provides the current assignment set. One loop per
// workspace serializes CLI calls, even when a write updates that subscription.
export function createWorkTracker(
  read: (url: string, runKey?: string, captainQuestions?: true) => Promise<{ state: State; question?: CaptainQuestion; updatedAt: string; projectId?: string; runId?: string }>,
  report: (value: Report) => Promise<unknown>,
  resumed: (projectId: string, sessions: { url: string; runId?: string }[]) => Promise<string[]>,
  deliver?: (row: Thread, question: CaptainQuestion, current: () => boolean) => Promise<void>,
) {
  let rows: TrackedLink[] = [];
  const next = new Map<string, number>();
  const sleeping = new Map<string, string>();
  const completedRuns = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let busy = false;
  const key = (row: TrackedLink) => JSON.stringify([row.publicId, row.revision]);

  // Project IDs stay on the desktop. Check the project summary in
  // batches until a thread needs another full status read.
  async function checkProject(projectId: string) {
    const group = rows.filter(row => sleeping.get(key(row)) === projectId && (next.get(key(row)) ?? 0) <= Date.now())
      .slice(0, 100);
    let changed: string[] = [];
    try {
      changed = await resumed(projectId, group.map(row => ({ url: row.canonicalUrl, runId: completedRuns.get(key(row)) })));
    } catch {
      // A failed listing says nothing about the last completed result.
    }
    for (const row of group) {
      const id = key(row);
      if (sleeping.get(id) !== projectId) continue;
      if (changed.includes(row.canonicalUrl)) {
        sleeping.delete(id);
        next.delete(id);
      } else next.set(id, Date.now() + resumeInterval);
    }
  }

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
          timer = setTimeout(run, due - now);
          return;
        }
        const project = sleeping.get(key(row));
        if (project) {
          await checkProject(project);
          continue;
        }
        const question = row.last?.question;
        if (deliver && row.captainQuestions && row.runKey && question && row.reply?.state === 'queued') {
          const current = () => active && rows.some(item => key(item) === key(row) &&
            item.last?.question?.id === question.id && item.reply?.state !== 'uncertain');
          try {
            await deliver(row, question, current);
          } catch { /* A claim may have lost a race. Read T3 before reporting anything. */ }
          if (!current()) { next.set(key(row), Date.now() + interval); continue; }
        }
        let observation: Observation | null = null;
        let completedProject: string | undefined;
        let runId: string | undefined;
        try {
          const value = await read(row.canonicalUrl, row.runKey, row.captainQuestions);
          const sourceUpdatedAt = Date.parse(value.updatedAt);
          if (Number.isSafeInteger(sourceUpdatedAt) && Object.hasOwn(workLabels, value.state)) {
            observation = { state: value.state, sourceUpdatedAt };
            if (row.captainQuestions && row.runKey && value.state === 'needs_input' && value.question) {
              const { id, text, choices } = value.question;
              observation.question = { id, text, choices };
            }
            if (value.state === 'completed' && !row.runKey) {
              completedProject = value.projectId;
              runId = value.runId;
            }
          }
        } catch (error) {
          if (error === 'remote') continue; // Leave another machine's status alone.
        } finally {
          // A choice can arrive during an unrelated in-flight status read.
          const current = rows.find(item => key(item) === key(row));
          if (current?.reply?.state === 'queued' && row.reply?.state !== 'queued') next.delete(key(row));
          else next.set(key(row), Date.now() + interval);
        }
        if (!active || !rows.some(item => key(item) === key(row) && item.previousAttempt === row.previousAttempt)) continue;
        if (observation && row.last && observation.sourceUpdatedAt < row.last.sourceUpdatedAt) continue;
        // A follow-up can start and finish between scans. Confirm the new
        // completion locally without syncing either T3 identifier.
        const previousRun = completedRuns.get(key(row));
        const newRun = runId && previousRun && runId !== previousRun && row.last?.state === 'completed'
          && observation && observation.sourceUpdatedAt > row.last.sourceUpdatedAt;
        const changed = observation ? observation.state !== row.last?.state ||
          observation.question?.id !== row.last?.question?.id : row.last !== null;
        if (changed || newRun) {
          try {
            await report({ publicId: row.publicId, expectedRevision: row.revision,
              previousAttempt: row.previousAttempt, observation, ...(row.runKey && { runKey: row.runKey }), ...(newRun && { newRun: true }) });
          } catch {
            continue; // Retry with a fresh CLI read, never replay an old result.
          }
        }
        if (completedProject && active) {
          const current = rows.find(item => key(item) === key(row));
          // The subscription confirming our write can arrive just after
          // the mutation result. A newer non-completed status wins.
          if (!current || (current.previousAttempt !== row.previousAttempt && current.last?.state !== 'completed')) continue;
          if (runId) completedRuns.set(key(row), runId);
          const sibling = rows.find(item => sleeping.get(key(item)) === completedProject);
          sleeping.set(key(row), completedProject);
          next.set(key(row), (sibling && next.get(key(sibling))) ?? Date.now() + resumeInterval);
        }
      }
    } finally {
      busy = false;
    }
  }

  return {
    update(value: TrackedLink[]) {
      const previous = new Map(rows.map(item => [key(item), item.previousAttempt]));
      // An answer from a phone wakes the local reader without a cloud timer.
      for (const item of value) {
        if (item.reply?.state === 'queued' && !rows.some(old => key(old) === key(item) &&
            old.last?.question?.id === item.last?.question?.id && old.reply?.state === 'queued')) next.delete(key(item));
      }
      rows = value;
      const current = new Map(rows.map(item => [key(item), item]));
      for (const id of completedRuns.keys()) if (!current.has(id)) completedRuns.delete(id);
      for (const id of next.keys()) {
        const item = current.get(id);
        if (!item || (sleeping.has(id) && item.last?.state !== 'completed' && item.previousAttempt !== previous.get(id))) {
          sleeping.delete(id);
          next.delete(id);
        }
      }
      return run();
    },
    stop() {
      active = false;
      clearTimeout(timer);
    },
  };
}
