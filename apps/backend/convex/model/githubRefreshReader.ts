export type GithubPrObservation = {
  number: number;
  url: string;
  updatedAt: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  reviewDecision?: null | "" | "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";
  checks?: "passed" | "failed" | "pending" | null;
  headOid?: string;
};

export type GithubPrReadResult =
  | { kind: "success"; observation: GithubPrObservation }
  | { kind: "unauthorized" | "unavailable" | "transient" | "rate_limited"; retryAfterMs?: number };

export type ReadGithubPr = (
  request: { repository: string; number: number; includeChecks?: boolean },
  accessToken: string,
) => Promise<GithubPrReadResult>;
