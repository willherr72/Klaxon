import type { Doc } from "../_generated/dataModel";
import type { Infer } from "convex/values";
import { validGrantedScopes, validRepository } from "./connectionPolicy";
import type { githubLane } from "./integrations";

export function parseGithubTimestamp(value: string): number | undefined {
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/u.exec(value);
  if (!parts) return undefined;
  const iso = parts[1] + "." + (parts[2] ?? "").padEnd(3, "0") + "Z";
  const timestamp = Date.parse(iso);
  return timestamp >= 0 && new Date(timestamp).toISOString() === iso ? timestamp : undefined;
}

export function githubPrKey(url: URL) {
  if (url.origin !== "https://github.com" || url.username || url.password) return undefined;
  const parts = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/|$)/u.exec(url.pathname);
  if (!parts || !validRepository(parts[1]) || !Number.isSafeInteger(Number(parts[2]))) return undefined;
  return parts[1].toLowerCase() + "#" + parts[2];
}

export function manualReference(link: Doc<"externalLinks">) {
  return link.provider === "url" && link.relationship === "reference" && !link.connectionId && link.removedAt === undefined;
}

type PullRequest = NonNullable<Doc<"externalLinks">["githubPullRequest"]>;

export function currentDirectRead(pr: PullRequest, connection: Doc<"integrationConnections">) {
  const read = pr.directRead;
  return pr.connectionId === connection._id && read?.ownerId === connection.userId &&
    read.connectionRevision === connection.revision ? read : undefined;
}

export function pullRequestSignals(pr: PullRequest, connection: Doc<"integrationConnections">) {
  const read = currentDirectRead(pr, connection);
  // A selected null is stored as an absent value inside the confirmed read.
  return {review: read ? read.review : pr.review, checks: read?.head ? read.head.checks : pr.checks, lane: read?.lane};
}

export type PullRequestLane = "merging" | "approved" | "review" | "progress";

/**
 * MergeLane's default rules, first match wins: the `mergify-queue` label, then a human approval with no
 * outstanding changes requested, then feedback from another human, then everything else. Without lane
 * facts (a read from before they were collected) GitHub's review decision is the best available guess.
 */
export function pullRequestLane(review: PullRequest["review"], lane: Infer<typeof githubLane> | undefined): PullRequestLane {
  if (!lane) return review === "approved" ? "approved" : review === "changes_requested" ? "review" : "progress";
  if (lane.queued) return "merging";
  if (lane.approved && review !== "changes_requested") return "approved";
  return lane.feedback || review === "changes_requested" ? "review" : "progress";
}

export function pullRequestSummary(link: Doc<"externalLinks">, connection: Doc<"integrationConnections"> | null) {
  const pr = link.githubPullRequest;
  if (!pr || pr.state === "removed" || !manualReference(link) || !connection ||
      connection._id !== pr.connectionId || connection.workspaceId !== link.workspaceId ||
      connection.provider !== "github" || connection.state !== "active" || !connection.secretRef ||
      !connection.scopeIds.includes(pr.repository) ||
      !validGrantedScopes("github", connection.requestedScopes, connection.grantedScopes)) return null;
  const {state} = pr;
  const signals = pullRequestSignals(pr, connection);
  const {review, lane} = signals;
  const checks = connection.grantedScopes?.includes("checks:read") ? signals.checks : undefined;
  let followUp: "merged"|"closed"|"changes_requested"|"checks_failed"|"review_required"|null = null;
  if (state !== "open") followUp = state;
  else if (review === "changes_requested") followUp = "changes_requested";
  else if (checks === "failed") followUp = "checks_failed";
  else if (review === "required") followUp = "review_required";
  return {state,review,checks,followUp,sourceUpdatedAt:pr.sourceUpdatedAt,
    ...(state === "open" && {lane: pullRequestLane(review, lane), ...(lane?.draft && {draft: true as const})})};
}
