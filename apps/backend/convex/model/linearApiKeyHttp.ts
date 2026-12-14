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

const opaqueId = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;

/**
 * Display names for the teams Linear listed, keyed by team ID, so Settings can show a name instead of an ID.
 * Bounded like everything else read from a provider: 64 teams, names trimmed to 120 characters. A team whose
 * name is missing or blank is left out, and the caller falls back to its ID.
 */
export function linearTeamNames(nodes: unknown): Record<string, string> {
  const names: Record<string, string> = {};
  if (!Array.isArray(nodes)) return names;
  let kept = 0;
  for (const node of nodes) {
    if (kept >= 64) break;
    // Convex record keys may not start with an underscore.
    if (!record(node) || typeof node.id !== "string" || !opaqueId.test(node.id) || node.id.startsWith("_") ||
        typeof node.name !== "string") continue;
    // Control characters and runs of whitespace would only break the row that shows the name.
    const name = [...node.name.replace(/[\p{Cc}\s]+/gu, " ").trim()].slice(0, 120).join("").trim();
    if (!name || Object.hasOwn(names, node.id)) continue;
    names[node.id] = name;
    kept += 1;
  }
  return names;
}

export type LinearKeyViewer = { kind: "viewer"; id: string; teamNames: Record<string, string> } | { kind: "rejected" } | { kind: "unverified" };

// The teams ride along only for their names; the account check needs the viewer alone.
const viewerQuery = "query KlaxonLinearViewer { viewer { id teams(first: 65) { nodes { id name } } } }";

export async function verifyLinearApiKey(send: typeof fetch, key: string): Promise<LinearKeyViewer> {
  try {
    const response = await send("https://api.linear.app/graphql", {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: linearAuthorizationHeader(key), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ query: viewerQuery }),
    });
    if (response.status === 401 || response.status === 403) return { kind: "rejected" };
    if (response.status !== 200 && response.status !== 400) return { kind: "unverified" };
    const body = await readBoundedJson(response, 64 * 1024);
    if (record(body) && Array.isArray(body.errors)) {
      const codes = body.errors.map(error => record(error) && record(error.extensions) && error.extensions.code);
      return codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED") ? { kind: "rejected" } : { kind: "unverified" };
    }
    const viewer = record(body) && record(body.data) && record(body.data.viewer) ? body.data.viewer : undefined;
    const id = viewer?.id;
    if (typeof id !== "string" || id.length === 0 || id.length > 512) return { kind: "unverified" };
    // The names are a courtesy: a reply without them still verifies the key.
    return { kind: "viewer", id, teamNames: linearTeamNames(record(viewer?.teams) ? viewer.teams.nodes : undefined) };
  } catch {
    // Network and parse errors never echo the key.
    return { kind: "unverified" };
  }
}

export type LinearKeyAccount =
  | { kind: "account"; id: string; teamIds: string[]; teamNames: Record<string, string>; moreTeams: boolean }
  | { kind: "rejected" } | { kind: "unverified" } | { kind: "no_teams" };

const accountQuery = "query KlaxonLinearAccount { viewer { id teams(first: 65) { nodes { id name } } } }";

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
    return { kind: "account", id: viewer.id, teamIds: ids.slice(0, 64), teamNames: linearTeamNames(nodes.slice(0, 64)),
      moreTeams: ids.length > 64 };
  } catch {
    // Network and parse errors never echo the key.
    return { kind: "unverified" };
  }
}
