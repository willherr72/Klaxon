import { makeFunctionReference } from 'convex/server';
import type { TaskStatus } from '../contracts';

export type PullRequestState = 'open' | 'closed' | 'merged';
export type PullRequestReview = 'required' | 'approved' | 'changes_requested';
export type PullRequestChecks = 'pending' | 'passed' | 'failed';
export type PullRequestFollowUp = 'merged' | 'closed' | 'changes_requested' | 'checks_failed' | 'review_required' | null;

/** Present only when the signed-in owner's own active GitHub connection confirms the PR. */
export type PullRequestSummary = {
  state: PullRequestState; review?: PullRequestReview; checks?: PullRequestChecks;
  followUp: PullRequestFollowUp; sourceUpdatedAt: number;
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

export type PullRequestGroup = 'attention' | 'open' | 'unverified' | 'finished';

export function pullRequestGroup(row: TrackedPullRequest): PullRequestGroup {
  if (row.verification !== 'verified') return 'unverified';
  const { followUp, state } = row.pullRequest;
  if (followUp === 'changes_requested' || followUp === 'checks_failed' || followUp === 'review_required') return 'attention';
  return state === 'open' ? 'open' : 'finished';
}
