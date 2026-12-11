import { readBoundedJson } from "./agentHttp";
import { linearAuthorizationHeader } from "./linearApiKeyHttp";
import { linearRateLimit } from "./linearHttp";
import { linearSourceInstant } from "./linearAssignedIssues";

// Status sync between a Klaxon task and the Linear issue it mirrors. Klaxon has four statuses that Linear's workflow
// states can express; Inbox and Archived have no Linear counterpart and never sync.
export const syncedStatuses = ["ready", "in_progress", "waiting", "done"] as const;
export type SyncedStatus = typeof syncedStatuses[number];
export type LinearState = { id: string; name: string; type: string; position?: number };

export function isSyncedStatus(status: string): status is SyncedStatus {
  return (syncedStatuses as readonly string[]).includes(status);
}

// Linear has no built-in blocked type, so teams add a started state named Blocked.
const blockedName = /block/iu;

/** The Klaxon status a Linear workflow state means, or undefined for triage, canceled and duplicate states. */
export function klaxonStatusForLinear(state: { name: string; type: string }): SyncedStatus | undefined {
  switch (state.type) {
    case "completed": return "done";
    case "started": return blockedName.test(state.name) ? "waiting" : "in_progress";
    case "unstarted":
    case "backlog": return "ready";
    default: return undefined;
  }
}

/**
 * The team's workflow state for a Klaxon status: the first completed state for Done, the first unstarted (else
 * backlog) state for Ready, a started state named like Blocked for Waiting, and a started state that is not, preferring
 * one named In Progress, for In progress. Every choice maps back to the same Klaxon status.
 */
export function linearStateFor(status: SyncedStatus, states: readonly LinearState[]): LinearState | undefined {
  const sorted = [...states].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const ofType = (type: string) => sorted.filter(state => state.type === type);
  switch (status) {
    case "done": return ofType("completed")[0];
    case "ready": return ofType("unstarted")[0] ?? ofType("backlog")[0];
    case "waiting": return ofType("started").find(state => blockedName.test(state.name));
    case "in_progress": {
      const started = ofType("started").filter(state => !blockedName.test(state.name));
      return started.find(state => /^in progress$/iu.test(state.name.trim())) ?? started[0];
    }
  }
}

export type PushResult =
  | { kind: "updated"; state: string; sourceUpdatedAt: number }
  | { kind: "unchanged"; state: string }
  | { kind: "no_state" | "not_found" | "forbidden" | "unauthorized" | "transient" }
  | { kind: "rate_limited"; retryAfterMs?: number };
type Failure = Exclude<PushResult, { kind: "updated" | "unchanged" }>;

const endpoint = "https://api.linear.app/graphql";
const opaqueId = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;
const statesQuery = `query KlaxonIssueStatus($id: String!) {
  issue(id: $id) {
    id
    state { id name type }
    team { states(first: 100) { nodes { id name type position } } }
  }
}`;
const updateMutation = `mutation KlaxonIssueStatus($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) {
    success
    issue { id updatedAt state { id name type } }
  }
}`;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function linearState(value: unknown): LinearState | undefined {
  if (!record(value) || typeof value.id !== "string" || !opaqueId.test(value.id) ||
      typeof value.name !== "string" || !value.name.trim() || value.name.length > 128 || /[\x00-\x1f\x7f]/u.test(value.name) ||
      typeof value.type !== "string" || !/^[a-z]{1,32}$/u.test(value.type)) return undefined;
  if (value.position !== undefined && (typeof value.position !== "number" || !Number.isFinite(value.position))) return undefined;
  return { id: value.id, name: value.name, type: value.type, ...(typeof value.position === "number" && { position: value.position }) };
}

async function graphql(send: typeof fetch, credential: string, query: string,
  variables: Record<string, string>): Promise<Failure | { kind: "data"; data: Record<string, unknown> }> {
  let response: Response | undefined;
  try {
    response = await send(endpoint, {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: linearAuthorizationHeader(credential), Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const { status, headers } = response;
    if (status === 401) return { kind: "unauthorized" };
    if (status === 403) return { kind: "forbidden" };
    if (status === 429) return linearRateLimit(headers);
    if ((status !== 200 && status !== 400) ||
        headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") return { kind: "transient" };
    const body = await readBoundedJson(response, 256 * 1024);
    if (record(body) && Array.isArray(body.errors) && body.errors.length) {
      const extensions = body.errors.map(error => record(error) && record(error.extensions) ? error.extensions : {});
      const codes = extensions.map(extension => String(extension.code ?? "").toUpperCase());
      const types = extensions.map(extension => String(extension.type ?? "").toLowerCase());
      if (codes.includes("RATELIMITED")) return linearRateLimit(headers);
      if (codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED")) return { kind: "unauthorized" };
      if (codes.includes("FORBIDDEN") || types.some(type => type.includes("forbidden") || type.includes("authorization"))) {
        return { kind: "forbidden" };
      }
      if (codes.includes("ENTITY_NOT_FOUND") || types.some(type => type.includes("not found"))) return { kind: "not_found" };
      return { kind: "transient" };
    }
    return record(body) && record(body.data) ? { kind: "data", data: body.data } : { kind: "transient" };
  } catch {
    // Network and parse errors never echo the credential or the provider body.
    return { kind: "transient" };
  } finally {
    void response?.body?.cancel().catch(() => undefined);
  }
}

/** Moves one Linear issue to the workflow state for a Klaxon status, unless its state already means that status. */
export async function pushLinearStatus(send: typeof fetch, credential: string, issueId: string,
  status: SyncedStatus): Promise<PushResult> {
  if (!opaqueId.test(issueId)) return { kind: "not_found" };
  const read = await graphql(send, credential, statesQuery, { id: issueId });
  if (read.kind !== "data") return read;
  const issue = read.data.issue;
  if (issue === null) return { kind: "not_found" };
  if (!record(issue) || issue.id !== issueId || !record(issue.team) || !record(issue.team.states) ||
      !Array.isArray(issue.team.states.nodes)) return { kind: "transient" };
  const current = linearState(issue.state);
  const states = issue.team.states.nodes.map(linearState);
  if (!current || !states.every((state): state is LinearState => state !== undefined)) return { kind: "transient" };
  if (klaxonStatusForLinear(current) === status) return { kind: "unchanged", state: current.name };
  const target = linearStateFor(status, states);
  if (!target) return { kind: "no_state" };
  const write = await graphql(send, credential, updateMutation, { id: issueId, stateId: target.id });
  if (write.kind !== "data") return write;
  const result = write.data.issueUpdate;
  if (!record(result) || result.success !== true || !record(result.issue) || result.issue.id !== issueId) return { kind: "transient" };
  const saved = linearState(result.issue.state);
  if (!saved || saved.id !== target.id) return { kind: "transient" };
  try {
    return { kind: "updated", state: saved.name, sourceUpdatedAt: linearSourceInstant(result.issue.updatedAt) };
  } catch {
    return { kind: "transient" };
  }
}
