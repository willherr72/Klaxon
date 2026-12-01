import { githubRateLimit } from "./githubRateLimit";
import { readBoundedJson } from "./agentHttp";
import { validRepository } from "./connectionPolicy";
import { parseGithubTimestamp } from "./githubPullRequest";

const endpoint = "https://api.github.com/graphql";
/** Open PRs read per repository per run. The newest-updated page is enough for discovery. */
export const discoveryPageSize = 50;
/** Individual review requests read per PR. Team requests are ignored. */
export const discoveryReviewerLimit = 10;
const maximumTitleLength = 1024;
// Only identity, title and the two user IDs that decide relevance. No bodies, diffs, comments or logins.
export const discoveryQuery = `query KlaxonDiscoverPullRequests($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${discoveryPageSize}, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number url title updatedAt
        author { __typename ... on User { databaseId } }
        reviewRequests(first: ${discoveryReviewerLimit}) { nodes { requestedReviewer { __typename ... on User { databaseId } } } }
      }
    }
  }
}`;

export type DiscoveredPullRequest = {
  number: number; url: string; title: string; updatedAt: string;
  authorId: number | null; reviewerIds: number[];
};

export type GithubDiscoveryReadResult =
  | { kind: "success"; records: DiscoveredPullRequest[] }
  | { kind: "unauthorized" | "unavailable" | "transient" | "malformed" }
  | { kind: "rate_limited"; retryAfterMs?: number };

export type ReadGithubDiscovery = (repository: string, accessToken: string) => Promise<GithubDiscoveryReadResult>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function githubUserId(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (!record(value) || typeof value.__typename !== "string") return undefined;
  if (value.__typename !== "User") return null;
  const id = value.databaseId;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export function validDiscoveredPullRequest(pr: DiscoveredPullRequest, repository: string) {
  return Number.isSafeInteger(pr.number) && pr.number > 0 && pr.number <= 2_147_483_647 &&
    typeof pr.url === "string" && pr.url.toLowerCase() === "https://github.com/" + repository.toLowerCase() + "/pull/" + pr.number &&
    typeof pr.title === "string" && pr.title.length <= maximumTitleLength &&
    typeof pr.updatedAt === "string" && parseGithubTimestamp(pr.updatedAt) !== undefined &&
    (pr.authorId === null || (Number.isSafeInteger(pr.authorId) && pr.authorId > 0)) &&
    Array.isArray(pr.reviewerIds) && pr.reviewerIds.length <= discoveryReviewerLimit &&
    pr.reviewerIds.every(id => Number.isSafeInteger(id) && id > 0);
}

/** A whole page parses or nothing does: one malformed node rejects the response. */
export function parseDiscoveryPage(body: unknown, repository: string): DiscoveredPullRequest[] | undefined {
  if (!record(body) || Object.keys(body).some(key => key !== "data" && key !== "extensions") ||
      !record(body.data) || !record(body.data.repository)) return;
  const connection = body.data.repository.pullRequests;
  if (!record(connection) || !Array.isArray(connection.nodes) || connection.nodes.length > discoveryPageSize) return;
  const records: DiscoveredPullRequest[] = [];
  const seen = new Set<number>();
  for (const node of connection.nodes) {
    if (!record(node) || typeof node.number !== "number" || seen.has(node.number)) return;
    const authorId = githubUserId(node.author);
    const requests = node.reviewRequests;
    if (authorId === undefined || !record(requests) || !Array.isArray(requests.nodes) ||
        requests.nodes.length > discoveryReviewerLimit) return;
    const reviewerIds: number[] = [];
    for (const request of requests.nodes) {
      if (!record(request)) return;
      const id = githubUserId(request.requestedReviewer);
      if (id === undefined) return;
      if (id !== null) reviewerIds.push(id);
    }
    const pr = { number: node.number, url: node.url as string, title: node.title as string,
      updatedAt: node.updatedAt as string, authorId, reviewerIds };
    if (!validDiscoveredPullRequest(pr, repository)) return;
    seen.add(pr.number);
    records.push(pr);
  }
  return records;
}

export function makeGithubDiscoveryReader(fetchImpl: (request: Request) => Promise<Response> = fetch): ReadGithubDiscovery {
  return async (repository, accessToken) => {
    if (!validRepository(repository)) return { kind: "unavailable" };
    const [owner, name] = repository.split("/");
    let response: Response | undefined;
    try {
      response = await fetchImpl(new Request(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: "Bearer " + accessToken, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": "Klaxon" },
        body: JSON.stringify({ query: discoveryQuery, variables: { owner, name } }),
      }));
      if (response.redirected) return { kind: "transient" };
      const { headers, status } = response;
      // Primary and secondary limits both answer 403 or 429 with retry-after or an exhausted quota.
      if (status === 429 || (status === 403 && (headers.has("retry-after") ||
          headers.get("x-ratelimit-remaining") === "0"))) return githubRateLimit(headers);
      if (status === 401) return { kind: "unauthorized" };
      if (status === 403 || status === 404) return { kind: "unavailable" };
      if (status !== 200 || headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return { kind: "transient" };
      }
      const body = await readBoundedJson(response, 256 * 1024);
      if (record(body) && "errors" in body) {
        if (Array.isArray(body.errors) && body.errors.some(error => record(error) && error.type === "RATE_LIMITED")) {
          return githubRateLimit(headers);
        }
        return { kind: "unavailable" };
      }
      const records = parseDiscoveryPage(body, repository);
      return records ? { kind: "success", records } : { kind: "malformed" };
    } catch {
      return { kind: "transient" };
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}
