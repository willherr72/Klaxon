/** Pull requests read in one batched request: one repository, at most this many numbers. */
export const batchReadLimit = 50;

export type GithubPrObservation = {
  number: number;
  url: string;
  updatedAt: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  reviewDecision?: null | "" | "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";
  checks?: "passed" | "failed" | "pending" | null;
  headOid?: string;
  lane?: GithubPrLaneSignals;
};

/**
 * Facts behind MergeLane's lanes, reduced to booleans when the response is read. No logins, names or
 * bodies are kept: `feedback` and `approved` count only human accounts other than the author.
 */
export type GithubPrLaneSignals = { draft: boolean; queued: boolean; approved: boolean; feedback: boolean };

export type GithubPrReadResult =
  | { kind: "success"; observation: GithubPrObservation }
  | { kind: "unauthorized" | "unavailable" | "transient" | "rate_limited"; retryAfterMs?: number };

export type ReadGithubPr = (
  request: { repository: string; number: number; includeChecks?: boolean },
  accessToken: string,
) => Promise<GithubPrReadResult>;

export type GithubPrBatchReadResult =
  | { kind: "success"; observations: GithubPrObservation[]; missing: number[] }
  | { kind: "unauthorized" | "unavailable" | "transient" | "rate_limited"; retryAfterMs?: number };

export type ReadGithubPrs = (
  request: { repository: string; numbers: number[]; includeChecks?: boolean },
  accessToken: string,
) => Promise<GithubPrBatchReadResult>;
