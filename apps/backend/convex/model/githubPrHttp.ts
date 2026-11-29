import { githubRateLimit } from "./githubRateLimit";
import { readBoundedJson } from "./agentHttp";
import { validRepository } from "./connectionPolicy";
import { parseGithubTimestamp } from "./githubPullRequest";
import type { GithubPrObservation, ReadGithubPr } from "./githubRefreshReader";

const endpoint = "https://api.github.com/graphql";
const checksFields = "headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }";
const query = (includeChecks: boolean) => `query KlaxonPullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { number url updatedAt state reviewDecision${includeChecks ? " " + checksFields : ""} }
  }
}`;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headChecks(pr: Record<string, unknown>): Required<Pick<GithubPrObservation, "headOid" | "checks">> | undefined {
  const { headRefOid, commits } = pr;
  if (typeof headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(headRefOid) ||
      !record(commits) || !Array.isArray(commits.nodes) || commits.nodes.length !== 1) return;
  const [node] = commits.nodes;
  if (!record(node) || !record(node.commit) || node.commit.oid !== headRefOid) return;
  const headOid = headRefOid.toLowerCase();
  const rollup = node.commit.statusCheckRollup;
  if (rollup === null) return { headOid, checks: null };
  if (!record(rollup)) return;
  switch (rollup.state) {
    case "SUCCESS": return { headOid, checks: "passed" };
    case "ERROR":
    case "FAILURE": return { headOid, checks: "failed" };
    case "EXPECTED":
    case "PENDING": return { headOid, checks: "pending" };
  }
}

function observation(body: unknown, repository: string, number: number, includeChecks: boolean): GithubPrObservation | undefined {
  if (!record(body) || Object.keys(body).some(key => key !== "data" && key !== "extensions") ||
      !record(body.data) || !record(body.data.repository)) return;
  const pr = body.data.repository.pullRequest;
  if (!record(pr) || pr.number !== number || typeof pr.url !== "string" ||
      pr.url.toLowerCase() !== "https://github.com/" + repository.toLowerCase() + "/pull/" + number) return;
  const { updatedAt, state, reviewDecision } = pr;
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return;
  if (reviewDecision !== null && reviewDecision !== "REVIEW_REQUIRED" &&
      reviewDecision !== "APPROVED" && reviewDecision !== "CHANGES_REQUESTED") return;
  if (typeof updatedAt !== "string" || parseGithubTimestamp(updatedAt) === undefined) return;
  const result: GithubPrObservation = { number, url: pr.url, updatedAt, state, reviewDecision };
  if (!includeChecks) return result;
  const aggregate = headChecks(pr);
  if (aggregate) return { ...result, ...aggregate };
}

export function makeGithubPrReader(fetchImpl: (request: Request) => Promise<Response> = fetch): ReadGithubPr {
  return async ({ repository, number, includeChecks }, accessToken) => {
    if (!validRepository(repository) || !Number.isInteger(number) || number < 1 || number > 2_147_483_647) {
      return { kind: "unavailable" };
    }
    const [owner, name] = repository.split("/");
    let response: Response | undefined;
    try {
      response = await fetchImpl(new Request(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: "Bearer " + accessToken, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": "Klaxon" },
        body: JSON.stringify({ query: query(includeChecks === true), variables: { owner, name, number } }),
      }));
      if (response.redirected) return { kind: "transient" };
      const { headers, status } = response;
      if (status === 429 || (status === 403 && (headers.has("retry-after") ||
          headers.get("x-ratelimit-remaining") === "0"))) return githubRateLimit(headers);
      if (status === 401) return { kind: "unauthorized" };
      if (status === 403 || status === 404) return { kind: "unavailable" };
      if (status !== 200 || headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return { kind: "transient" };
      }
      const body = await readBoundedJson(response, 32 * 1024);
      if (record(body) && "errors" in body) {
        if (Array.isArray(body.errors) && body.errors.some(error => record(error) && error.type === "RATE_LIMITED")) {
          return githubRateLimit(headers);
        }
        return { kind: "unavailable" };
      }
      const pr = observation(body, repository, number, includeChecks === true);
      return pr ? { kind: "success", observation: pr } : { kind: "unavailable" };
    } catch {
      return { kind: "transient" };
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}
