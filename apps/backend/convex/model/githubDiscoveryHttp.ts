import { githubRateLimit } from "./githubRateLimit";
import { readBoundedJson } from "./agentHttp";
import { validRepository } from "./connectionPolicy";
import { parseGithubTimestamp } from "./githubPullRequest";

const endpoint = "https://api.github.com/graphql";
/** Open PRs by the owner read per repository per run. Search returns only theirs, however old. */
export const discoveryPageSize = 100;
/** Kept for the record shape; discovery no longer reads review requests. */
export const discoveryReviewerLimit = 10;
const maximumTitleLength = 1024;
// Only identity, title and the author's user ID, which decides relevance. No bodies, diffs, comments or logins.
export const discoveryQuery = `query KlaxonDiscoverPullRequests($search: String!) {
  search(query: $search, type: ISSUE, first: ${discoveryPageSize}) {
    nodes {
      __typename
      ... on PullRequest {
        number url title updatedAt
        author { __typename ... on User { databaseId } }
      }
    }
  }
}`;

/** GitHub logins are 1-39 letters, digits or single hyphens, so one cannot add search qualifiers. */
export function validGithubLogin(login: unknown): login is string {
  return typeof login === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login);
}

/** Open pull requests in one repository written by one user. */
export function discoverySearch(repository: string, login: string) {
  return "repo:" + repository + " is:pr is:open author:" + login;
}

export type DiscoveredPullRequest = {
  number: number; url: string; title: string; updatedAt: string;
  authorId: number | null; reviewerIds: number[];
};

export type GithubDiscoveryReadResult =
  | { kind: "success"; records: DiscoveredPullRequest[] }
  | { kind: "unauthorized" | "unavailable" | "transient" | "malformed" }
  | { kind: "rate_limited"; retryAfterMs?: number };

export type ReadGithubDiscovery = (repository: string, accessToken: string, login: string) => Promise<GithubDiscoveryReadResult>;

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
      !record(body.data) || !record(body.data.search)) return;
  const nodes = body.data.search.nodes;
  if (!Array.isArray(nodes) || nodes.length > discoveryPageSize) return;
  const records: DiscoveredPullRequest[] = [];
  const seen = new Set<number>();
  for (const node of nodes) {
    if (!record(node) || node.__typename !== "PullRequest" || typeof node.number !== "number" || seen.has(node.number)) return;
    const authorId = githubUserId(node.author);
    if (authorId === undefined) return;
    const pr = { number: node.number, url: node.url as string, title: node.title as string,
      updatedAt: node.updatedAt as string, authorId, reviewerIds: [] };
    // The URL must name the requested repository, so a search result elsewhere rejects the page.
    if (!validDiscoveredPullRequest(pr, repository)) return;
    seen.add(pr.number);
    records.push(pr);
  }
  return records;
}

export function makeGithubDiscoveryReader(fetchImpl: (request: Request) => Promise<Response> = fetch): ReadGithubDiscovery {
  return async (repository, accessToken, login) => {
    if (!validRepository(repository) || !validGithubLogin(login)) return { kind: "unavailable" };
    let response: Response | undefined;
    try {
      response = await fetchImpl(new Request(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: "Bearer " + accessToken, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": "Klaxon" },
        body: JSON.stringify({ query: discoveryQuery, variables: { search: discoverySearch(repository, login) } }),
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
