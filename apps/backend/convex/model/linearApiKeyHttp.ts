import { readBoundedJson } from "./agentHttp";

// Linear personal API keys look like `lin_api_` followed by an alphanumeric secret.
export const linearApiKeyPattern = /^lin_api_[A-Za-z0-9]{20,128}$/u;

/**
 * Linear sends personal API keys bare and OAuth access tokens as a Bearer credential.
 * https://linear.app/developers/graphql#authentication
 */
export function linearAuthorizationHeader(credential: string) {
  return linearApiKeyPattern.test(credential) ? credential : "Bearer " + credential;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type LinearKeyViewer = { kind: "viewer"; id: string } | { kind: "rejected" } | { kind: "unverified" };

export async function verifyLinearApiKey(send: typeof fetch, key: string): Promise<LinearKeyViewer> {
  try {
    const response = await send("https://api.linear.app/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: linearAuthorizationHeader(key), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ query: "query KlaxonLinearViewer { viewer { id } }" }),
    });
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    if (response.status !== 200 && response.status !== 400) return { kind: "unverified" };
    const body = await readBoundedJson(response, 16_384);
    if (record(body) && Array.isArray(body.errors)) {
      const codes = body.errors.map(error => record(error) && record(error.extensions) && error.extensions.code);
      return codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED") ? { kind: "rejected" } : { kind: "unverified" };
    }
    const id = record(body) && record(body.data) && record(body.data.viewer) ? body.data.viewer.id : undefined;
    return typeof id === "string" && id.length > 0 && id.length <= 512 ? { kind: "viewer", id } : { kind: "unverified" };
  } catch {
    // Network and parse errors never echo the key.
    return { kind: "unverified" };
  }
}

export type LinearKeyAccount =
  | { kind: "account"; id: string; teamIds: string[]; moreTeams: boolean }
  | { kind: "rejected" } | { kind: "unverified" } | { kind: "no_teams" };

const accountQuery = "query KlaxonLinearAccount { viewer { id teams(first: 65) { nodes { id } } } }";
const opaqueId = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;

/**
 * One request finds who a personal API key belongs to and the teams they are a member of, so the owner can connect
 * by pasting the key alone. A connection holds at most 64 teams; `moreTeams` says the member has more than that.
 */
export async function discoverLinearAccount(send: typeof fetch, key: string): Promise<LinearKeyAccount> {
  try {
    const response = await send("https://api.linear.app/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: linearAuthorizationHeader(key), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ query: accountQuery }),
    });
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    if (response.status !== 200 && response.status !== 400) return { kind: "unverified" };
    const body = await readBoundedJson(response, 64 * 1024);
    if (record(body) && Array.isArray(body.errors)) {
      const codes = body.errors.map(error => record(error) && record(error.extensions) && error.extensions.code);
      return codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED") ? { kind: "rejected" } : { kind: "unverified" };
    }
    const viewer = record(body) && record(body.data) && record(body.data.viewer) ? body.data.viewer : undefined;
    const nodes = viewer && record(viewer.teams) && Array.isArray(viewer.teams.nodes) ? viewer.teams.nodes : undefined;
    if (!viewer || typeof viewer.id !== "string" || !opaqueId.test(viewer.id) || !nodes) return { kind: "unverified" };
    const ids = nodes.map(node => record(node) ? node.id : undefined);
    if (!ids.every((id): id is string => typeof id === "string" && opaqueId.test(id)) || new Set(ids).size !== ids.length) {
      return { kind: "unverified" };
    }
    if (!ids.length) return { kind: "no_teams" };
    return { kind: "account", id: viewer.id, teamIds: ids.slice(0, 64), moreTeams: ids.length > 64 };
  } catch {
    // Network and parse errors never echo the key.
    return { kind: "unverified" };
  }
}
