import { readBoundedJson } from "./agentHttp";
import { validRepository } from "./connectionPolicy";
import { validGithubAdminLogin } from "./providerTokens";

// Classic (`ghp_`) and fine-grained (`github_pat_`) personal access tokens.
// https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/
export const githubTokenPattern = /^(?:ghp_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,245})$/u;

export type GithubTokenCheck =
  | { kind: "viewer"; id: number; login: string }
  | { kind: "rejected" | "unverified" | "sso" }
  | { kind: "repository"; repository: string }
  | { kind: "permission"; repository: string; permission: "pull_requests" | "checks" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const checksField = " defaultBranchRef { target { ... on Commit { statusCheckRollup { state } } } }";

/** One GraphQL request proves who the token belongs to and that it can read each selected repository's pull
 *  requests (and check status, when requested). Only identity and permission outcomes are kept. */
export function githubTokenQuery(repositories: readonly string[], includeChecks: boolean) {
  const variables: Record<string, string> = {};
  const params: string[] = [];
  const fields = repositories.map((repository, index) => {
    const [owner, name] = repository.split("/");
    variables["o" + index] = owner;
    variables["n" + index] = name;
    params.push("$o" + index + ": String!", "$n" + index + ": String!");
    return "r" + index + ": repository(owner: $o" + index + ", name: $n" + index + ") { pullRequests(first: 1) { totalCount }" +
      (includeChecks ? checksField : "") + " }";
  });
  return { query: "query KlaxonGithubToken(" + params.join(", ") + ") { viewer { databaseId login } " + fields.join(" ") + " }",
    variables };
}

export async function verifyGithubToken(send: typeof fetch, token: string, repositories: readonly string[],
  includeChecks: boolean): Promise<GithubTokenCheck> {
  if (!repositories.length || !repositories.every(validRepository)) return { kind: "unverified" };
  try {
    const response = await send("https://api.github.com/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json",
        "User-Agent": "Klaxon" },
      body: JSON.stringify(githubTokenQuery(repositories, includeChecks)),
    });
    if (response.status === 401) return { kind: "rejected" };
    // Organizations with SAML single sign-on refuse tokens that were not authorized for them.
    if (response.headers.has("x-github-sso")) return { kind: "sso" };
    if (response.status !== 200) return { kind: "unverified" };
    const body = await readBoundedJson(response, 64 * 1024);
    if (!record(body)) return { kind: "unverified" };
    const data = record(body.data) ? body.data : {};
    for (const error of Array.isArray(body.errors) ? body.errors : []) {
      if (!record(error)) return { kind: "unverified" };
      if (typeof error.message === "string" && /\bSAML\b/u.test(error.message)) return { kind: "sso" };
      const path = Array.isArray(error.path) ? error.path : [];
      const index = typeof path[0] === "string" && /^r\d+$/u.test(path[0]) ? Number(path[0].slice(1)) : -1;
      const repository = repositories[index];
      if (!repository) return { kind: "unverified" };
      if (error.type === "NOT_FOUND") return { kind: "repository", repository };
      if (error.type === "FORBIDDEN") {
        return { kind: "permission", repository, permission: path.includes("defaultBranchRef") ? "checks" : "pull_requests" };
      }
      return { kind: "unverified" };
    }
    const viewer = data.viewer;
    if (!record(viewer) || !Number.isSafeInteger(viewer.databaseId) || (viewer.databaseId as number) <= 0 ||
        !validGithubAdminLogin(viewer.login)) return { kind: "unverified" };
    for (const [index, repository] of repositories.entries()) {
      const repo = data["r" + index];
      if (!record(repo)) return { kind: "repository", repository };
      if (!record(repo.pullRequests)) return { kind: "permission", repository, permission: "pull_requests" };
    }
    return { kind: "viewer", id: viewer.databaseId as number, login: viewer.login };
  } catch {
    // Network and parse errors never echo the token.
    return { kind: "unverified" };
  }
}

export type GithubTokenAccount =
  | { kind: "account"; id: number; login: string; repositories: string[]; moreRepositories: boolean }
  | { kind: "rejected" | "unverified" | "sso" | "no_repositories" };

const accountQuery = "query KlaxonGithubAccount { viewer { databaseId login repositories(first: 100, " +
  "affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], " +
  "orderBy: { field: PUSHED_AT, direction: DESC }) { totalCount nodes { nameWithOwner isArchived pullRequests(first: 1) { totalCount } } } } }";

/**
 * One request finds who a personal access token belongs to and the repositories whose pull requests it can read, most
 * recently pushed first, so the owner can connect by pasting the token alone. Archived repositories and ones the token
 * cannot read pull requests in are left out. A connection holds at most 64 repositories.
 */
export async function discoverGithubAccount(send: typeof fetch, token: string): Promise<GithubTokenAccount> {
  try {
    const response = await send("https://api.github.com/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json",
        "User-Agent": "Klaxon" },
      body: JSON.stringify({ query: accountQuery }),
    });
    if (response.status === 401) return { kind: "rejected" };
    if (response.status !== 200) return { kind: response.headers.has("x-github-sso") ? "sso" : "unverified" };
    const body = await readBoundedJson(response, 256 * 1024);
    if (!record(body)) return { kind: "unverified" };
    const viewer = record(body.data) ? body.data.viewer : undefined;
    // Errors on single repositories (no pull request access, single sign-on) only leave those repositories out.
    if (!record(viewer) || !Number.isSafeInteger(viewer.databaseId) || (viewer.databaseId as number) <= 0 ||
        !validGithubAdminLogin(viewer.login) || !record(viewer.repositories) || !Array.isArray(viewer.repositories.nodes)) {
      return { kind: response.headers.has("x-github-sso") ? "sso" : "unverified" };
    }
    const seen = new Set<string>();
    const readable: string[] = [];
    for (const node of viewer.repositories.nodes) {
      if (!record(node) || typeof node.nameWithOwner !== "string" || !validRepository(node.nameWithOwner) ||
          node.isArchived === true || !record(node.pullRequests)) continue;
      const key = node.nameWithOwner.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      readable.push(node.nameWithOwner);
    }
    if (!readable.length) return { kind: response.headers.has("x-github-sso") ? "sso" : "no_repositories" };
    const total = Number.isSafeInteger(viewer.repositories.totalCount) ? viewer.repositories.totalCount as number : readable.length;
    return { kind: "account", id: viewer.databaseId as number, login: viewer.login, repositories: readable.slice(0, 64),
      moreRepositories: readable.length > 64 || total > viewer.repositories.nodes.length };
  } catch {
    // Network and parse errors never echo the token.
    return { kind: "unverified" };
  }
}
