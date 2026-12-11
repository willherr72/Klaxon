import { githubRateLimit } from "./githubRateLimit";
import { readBoundedJson } from "./agentHttp";
import { validRepository } from "./connectionPolicy";
import { parseGithubTimestamp } from "./githubPullRequest";
import { batchReadLimit, type GithubPrLaneSignals, type GithubPrObservation, type ReadGithubPr, type ReadGithubPrs } from "./githubRefreshReader";

const endpoint = "https://api.github.com/graphql";
const checksFields = "headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }";
/** Labels, reviews and conversation comments read per PR to place it in a MergeLane lane. */
export const laneReadLimit = 30;
/** The label Mergify adds while a PR waits in its merge queue. */
export const mergeQueueLabel = "mergify-queue";
// Who acted, as a numeric ID and account type only: no logins, names, bodies or review text.
const actor = "author { __typename ... on User { databaseId } }";
const laneFields = `isDraft ${actor} labels(first: ${laneReadLimit}) { nodes { name } } ` +
  `latestOpinionatedReviews(first: ${laneReadLimit}) { nodes { state ${actor} } } ` +
  `latestReviews(first: ${laneReadLimit}) { nodes { ${actor} } } comments(last: ${laneReadLimit}) { nodes { ${actor} } }`;
const query = (includeChecks: boolean) => `query KlaxonPullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { number url updatedAt state reviewDecision ${laneFields}${includeChecks ? " " + checksFields : ""} }
  }
}`;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A human account's ID, null for a deleted account, bot, app or organization, undefined when malformed. */
function humanId(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (!record(value) || typeof value.__typename !== "string") return undefined;
  if (value.__typename !== "User") return null;
  const id = value.databaseId;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function nodes(connection: unknown): unknown[] | undefined {
  return record(connection) && Array.isArray(connection.nodes) && connection.nodes.length <= laneReadLimit
    ? connection.nodes : undefined;
}

/**
 * Reduces the lane fields to MergeLane's facts. Approval and changes requested come from each reviewer's
 * latest opinionated review, so a later comment-only review does not revoke an approval. Without access
 * to conversation comments, feedback is judged from reviews alone.
 */
function laneSignals(pr: Record<string, unknown>, commentsUnreadable: boolean): GithubPrLaneSignals | undefined {
  if (typeof pr.isDraft !== "boolean") return;
  const authorId = humanId(pr.author);
  if (authorId === undefined) return;
  const labels = nodes(pr.labels);
  const opinions = nodes(pr.latestOpinionatedReviews);
  const reviews = nodes(pr.latestReviews);
  const comments = commentsUnreadable && pr.comments === null ? [] : nodes(pr.comments);
  if (!labels || !opinions || !reviews || !comments) return;
  let queued = false;
  for (const label of labels) {
    if (!record(label) || typeof label.name !== "string") return;
    if (label.name.toLowerCase() === mergeQueueLabel) queued = true;
  }
  // true for another human, false for the author or an automated account, undefined when malformed.
  const otherHuman = (node: unknown) => {
    if (!record(node)) return undefined;
    const id = humanId(node.author);
    return id === undefined ? undefined : id !== null && id !== authorId;
  };
  let approvals = 0, changes = 0, feedback = false;
  for (const review of opinions) {
    const other = otherHuman(review);
    if (other === undefined || !record(review) || typeof review.state !== "string") return;
    if (other && review.state === "APPROVED") approvals++;
    if (other && review.state === "CHANGES_REQUESTED") changes++;
  }
  for (const node of [...reviews, ...comments]) {
    const other = otherHuman(node);
    if (other === undefined) return;
    feedback ||= other;
  }
  return { draft: pr.isDraft, queued, approved: approvals > 0 && changes === 0, feedback: feedback || approvals + changes > 0 };
}

/** Errors that only withhold conversation comments, as a token without issue access can return. */
function onlyCommentsWithheld(body: Record<string, unknown>) {
  return Array.isArray(body.errors) && body.errors.length > 0 && record(body.data) && body.errors.every(error =>
    record(error) && Array.isArray(error.path) && error.path[0] === "repository" && error.path[1] === "pullRequest" &&
    error.path[2] === "comments");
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

function observation(body: unknown, repository: string, number: number, includeChecks: boolean,
  commentsUnreadable = false): GithubPrObservation | undefined {
  if (!record(body) || Object.keys(body).some(key => key !== "data" && key !== "extensions") ||
      !record(body.data) || !record(body.data.repository)) return;
  return observePr(body.data.repository.pullRequest, repository, number, includeChecks, commentsUnreadable);
}

function observePr(pr: unknown, repository: string, number: number, includeChecks: boolean,
  commentsUnreadable: boolean): GithubPrObservation | undefined {
  if (!record(pr) || pr.number !== number || typeof pr.url !== "string" ||
      pr.url.toLowerCase() !== "https://github.com/" + repository.toLowerCase() + "/pull/" + number) return;
  const { updatedAt, state, reviewDecision } = pr;
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return;
  if (reviewDecision !== null && reviewDecision !== "REVIEW_REQUIRED" &&
      reviewDecision !== "APPROVED" && reviewDecision !== "CHANGES_REQUESTED") return;
  if (typeof updatedAt !== "string" || parseGithubTimestamp(updatedAt) === undefined) return;
  const lane = laneSignals(pr, commentsUnreadable);
  if (!lane) return;
  const result: GithubPrObservation = { number, url: pr.url, updatedAt, state, reviewDecision, lane };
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
      const body = await readBoundedJson(response, 64 * 1024);
      let commentsUnreadable = false;
      if (record(body) && "errors" in body) {
        if (Array.isArray(body.errors) && body.errors.some(error => record(error) && error.type === "RATE_LIMITED")) {
          return githubRateLimit(headers);
        }
        if (!onlyCommentsWithheld(body)) return { kind: "unavailable" };
        commentsUnreadable = true;
      }
      const data = commentsUnreadable && record(body) ? { data: body.data } : body;
      const pr = observation(data, repository, number, includeChecks === true, commentsUnreadable);
      return pr ? { kind: "success", observation: pr } : { kind: "unavailable" };
    } catch {
      return { kind: "transient" };
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}

const alias = (number: number) => "p" + number;
const batchQuery = (numbers: number[], includeChecks: boolean) => `query KlaxonPullRequests($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
${numbers.map(number => `    ${alias(number)}: pullRequest(number: ${number}) { number url updatedAt state reviewDecision ${laneFields}${
  includeChecks ? " " + checksFields : ""} }`).join("\n")}
  }
}`;

/**
 * Reads every listed pull request in one repository with a single GraphQL request. A pull request GitHub
 * cannot return (deleted, moved, or hidden from this grant) is listed in `missing`; the rest still count.
 */
export function makeGithubPrBatchReader(fetchImpl: (request: Request) => Promise<Response> = fetch): ReadGithubPrs {
  return async ({ repository, numbers, includeChecks }, accessToken) => {
    if (!validRepository(repository) || numbers.length < 1 || numbers.length > batchReadLimit ||
        new Set(numbers).size !== numbers.length ||
        numbers.some(number => !Number.isInteger(number) || number < 1 || number > 2_147_483_647)) {
      return { kind: "unavailable" };
    }
    const [owner, name] = repository.split("/");
    const checks = includeChecks === true;
    let response: Response | undefined;
    try {
      response = await fetchImpl(new Request(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: "Bearer " + accessToken, Accept: "application/json",
          "Content-Type": "application/json", "User-Agent": "Klaxon" },
        body: JSON.stringify({ query: batchQuery(numbers, checks), variables: { owner, name } }),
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
      const body = await readBoundedJson(response, 64 * 1024 * numbers.length);
      if (!record(body) || Object.keys(body).some(key => key !== "data" && key !== "extensions" && key !== "errors") ||
          !record(body.data) || !record(body.data.repository)) {
        return record(body) && Array.isArray(body.errors) && body.errors.some(error => record(error) && error.type === "RATE_LIMITED")
          ? githubRateLimit(headers) : { kind: "unavailable" };
      }
      const aliases = new Map(numbers.map(number => [alias(number), number]));
      const withheld = new Set<number>(), failed = new Set<number>();
      if ("errors" in body) {
        if (!Array.isArray(body.errors)) return { kind: "unavailable" };
        for (const error of body.errors) {
          if (record(error) && error.type === "RATE_LIMITED") return githubRateLimit(headers);
          // Every error must belong to one listed pull request; anything wider makes the whole read unusable.
          const path = record(error) && Array.isArray(error.path) ? error.path : [];
          const number = path[0] === "repository" && typeof path[1] === "string" ? aliases.get(path[1]) : undefined;
          if (number === undefined) return { kind: "unavailable" };
          if (path[2] === "comments" && path.length >= 3) withheld.add(number);
          else failed.add(number);
        }
      }
      const repositoryData = body.data.repository;
      const observations: GithubPrObservation[] = [];
      const missing: number[] = [];
      for (const number of numbers) {
        const pr = repositoryData[alias(number)];
        const observed = failed.has(number) || !record(pr) ? undefined
          : observePr(pr, repository, number, checks, withheld.has(number));
        if (observed) observations.push(observed);
        else missing.push(number);
      }
      return { kind: "success", observations, missing };
    } catch {
      return { kind: "transient" };
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}
