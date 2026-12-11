import { makeFunctionReference } from 'convex/server';
import type { TaskStatus } from '../contracts';

export type PullRequestState = 'open' | 'closed' | 'merged';
export type PullRequestReview = 'required' | 'approved' | 'changes_requested';
export type PullRequestChecks = 'pending' | 'passed' | 'failed';
export type PullRequestFollowUp = 'merged' | 'closed' | 'changes_requested' | 'checks_failed' | 'review_required' | null;

/** MergeLane's workflow lanes for an open PR. */
export type PullRequestLane = 'progress' | 'review' | 'approved' | 'merging';

/** Present only when the signed-in owner's own active GitHub connection confirms the PR. */
export type PullRequestSummary = {
  state: PullRequestState; review?: PullRequestReview; checks?: PullRequestChecks;
  followUp: PullRequestFollowUp; sourceUpdatedAt: number;
  /** Open PRs only. The server applies MergeLane's rules: merge queue label, approval, human feedback, otherwise in progress. */
  lane?: PullRequestLane; draft?: true;
};

export type TrackedPullRequest = {
  publicId: string; canonicalUrl?: string; label?: string;
  /** `owner/repo#123` */
  reference: string; repository: string; number: number;
  task: { publicId: string; title: string; status: TaskStatus };
} & ({ verification: 'verified'; pullRequest: PullRequestSummary } | { verification: 'unverified'; pullRequest?: undefined });

export type PullRequestPage = { page: TrackedPullRequest[]; isDone: boolean; continueCursor: string;
  pageStatus?: 'SplitRecommended' | 'SplitRequired' | null };
export type PullRequestListArgs = { workspaceId: string; paginationOpts: { cursor: string | null; numItems: number; id?: number } };

export const pullRequestQueries = {
  list: makeFunctionReference<'query', PullRequestListArgs, PullRequestPage>('pullRequests:list'),
};

/** Counts from asking GitHub for every tracked pull request now. `off` is always 0: nothing is read on a schedule. */
export type RefreshNowResult = { queued: number; repositories: number; recent: number; off: number };
export const refreshNow = makeFunctionReference<'mutation', { workspaceId: string }, RefreshNowResult>('pullRequests:refreshNow');

export type PullRequestGroup = 'attention' | 'open' | 'unverified' | 'finished';

export function pullRequestGroup(row: TrackedPullRequest): PullRequestGroup {
  if (row.verification !== 'verified') return 'unverified';
  const { followUp, state } = row.pullRequest;
  if (followUp === 'changes_requested' || followUp === 'checks_failed' || followUp === 'review_required') return 'attention';
  return state === 'open' ? 'open' : 'finished';
}

/** Left to right in the order MergeLane lays out its tab groups; a PR moves rightward as it nears merge. */
export const pullRequestLanes: readonly { key: PullRequestLane; title: string; hint: string }[] = [
  { key: 'progress', title: 'In progress', hint: 'Your PRs with no human feedback yet' },
  { key: 'review', title: 'In review', hint: 'Comments or reviews from others' },
  { key: 'approved', title: 'Approved', hint: 'Approved, no open change requests' },
  { key: 'merging', title: 'Merging', hint: 'Has the mergify-queue label' },
];

/** The lane of a verified open PR, or undefined for one without live status or no longer open. */
export function pullRequestLane(row: TrackedPullRequest): PullRequestLane | undefined {
  if (row.verification !== 'verified' || row.pullRequest.state !== 'open') return undefined;
  const { lane, review } = row.pullRequest;
  // A backend without lane facts still returns the review decision.
  return lane ?? (review === 'approved' ? 'approved' : review === 'changes_requested' ? 'review' : 'progress');
}
