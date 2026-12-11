import { readBoundedJson } from "./agentHttp";
import type { ReadAssignedIssues } from "./linearAssignedPoll";
import { linearAuthorizationHeader } from "./linearApiKeyHttp";

const endpoint = "https://api.linear.app/graphql";
const query = `query KlaxonAssignedIssues($first: Int!, $after: String, $filter: IssueFilter!) {
  viewer {
    id
    assignedIssues(first: $first, after: $after, filter: $filter, includeArchived: true) {
      nodes {
        id identifier title updatedAt archivedAt completedAt canceledAt priority dueDate url
        team { id }
        assignee { id }
        state { name type }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export function linearRateLimit(headers: Headers) {
  const now = Date.now();
  const after = headers.get("retry-after") ?? "";
  const delays: number[] = [];
  if (/^\d+$/.test(after)) delays.push(Number(after) * 1_000);
  else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),/.test(after) && Number.isFinite(Date.parse(after))) {
    delays.push(Date.parse(after) - now);
  }
  for (const budget of ["requests", "complexity", "endpoint-requests"]) {
    const name = "x-ratelimit-" + budget;
    const reset = headers.get(name + "-reset") ?? "";
    if (headers.get(name + "-remaining") === "0" && /^\d+$/.test(reset)) delays.push(Number(reset) - now);
  }
  const kind = "rate_limited" as const;
  if (!delays.length) return { kind };
  return { kind, retryAfterMs: Math.min(8.64e15 - now, Math.max(0, ...delays)) };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function linearHttpReader(send: (request: Request) => Promise<Response>): ReadAssignedIssues {
  return async ({ teamId, after, first }, accessToken) => {
    let response: Response | undefined;
    try {
      response = await send(new Request(endpoint, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { Authorization: linearAuthorizationHeader(accessToken), Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { first, after, filter: { team: { id: { eq: teamId } } } } }),
      }));
      const { status, headers } = response;
      if (response.redirected) return { kind: "transient" };
      if (status === 401) return { kind: "unauthorized" };
      if (status === 429) return linearRateLimit(headers);
      if ((status !== 200 && status !== 400 && status !== 403) ||
          headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return { kind: "transient" };
      }
      const body = await readBoundedJson(response, status === 200 ? 1_048_576 : 8_192);
      if (record(body) && "errors" in body) {
        if (Array.isArray(body.errors)) {
          const codes = body.errors.map(error => record(error) && record(error.extensions) && error.extensions.code);
          if (codes.includes("RATELIMITED")) return linearRateLimit(headers);
          if (codes.includes("AUTHENTICATION_ERROR") || codes.includes("UNAUTHENTICATED")) return { kind: "unauthorized" };
        }
        return { kind: "transient" };
      }
      // The poll validates the full envelope, viewer and each issue before it commits the page.
      return status === 200 ? { kind: "page", graphPage: body } : { kind: "transient" };
    } catch {
      return { kind: "transient" };
    } finally {
      void response?.body?.cancel().catch(() => undefined);
    }
  };
}
