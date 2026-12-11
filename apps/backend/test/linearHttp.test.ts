import { expect, test, vi } from "vitest";
import { linearHttpReader } from "../convex/model/linearHttp";

const scope = { accountId: "fixture-viewer", teamId: "fixture-team", after: null, first: 50 } as const;
const page = { data: { viewer: { id: scope.accountId, assignedIssues: {
  nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
} } } };
const read = (response: Response) => linearHttpReader(async () => response)(scope, "fixture-access");

test.each([null, 'a+/=" }]'])("sends one fixed viewer query with the saved cursor %s as a variable", async after => {
  const requests: Request[] = [];
  const reader = linearHttpReader(async request => {
    requests.push(request);
    return Response.json(page);
  });
  expect(await reader({ ...scope, after }, "fixture-access")).toEqual({ kind: "page", graphPage: page });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request.url).toBe("https://api.linear.app/graphql");
  expect(request.method).toBe("POST");
  expect(request.redirect).toBe("error");
  expect(request.credentials).toBe("omit");
  expect(request.headers.get("authorization")).toBe("Bearer fixture-access");
  expect(request.headers.get("content-type")).toBe("application/json");
  const { query, variables } = await request.json();
  expect(variables).toEqual({ first: 50, after, filter: { team: { id: { eq: "fixture-team" } } } });
  const selection = query.replace(/\s+/g, " ");
  expect(selection).toMatch(/^query \w+\(\$first: Int!, \$after: String, \$filter: IssueFilter!\)/);
  expect(selection).toContain("viewer { id assignedIssues(first: $first, after: $after, filter: $filter, includeArchived: true)");
  expect(selection).toContain("pageInfo { hasNextPage endCursor }");
  for (const field of ["id", "identifier", "title", "updatedAt", "archivedAt", "completedAt", "canceledAt",
    "priority", "dueDate", "url", "assignee { id }", "team { id }", "state { name type }"]) {
    expect(selection).toContain(field);
  }
  expect(query).not.toMatch(/mutation|fixture-|description|comments/);
});

test.each([200, 400])("recognizes Linear GraphQL throttling at HTTP %i even alongside partial data", async status => {
  const response = Response.json({ ...page, errors: [
    { message: "private diagnostic", extensions: { code: "RATELIMITED", type: "Ratelimited", statusCode: 400 } },
  ] }, { status, headers: { "retry-after": "93" } });
  expect(await read(response)).toEqual({ kind: "rate_limited", retryAfterMs: 93_000 });
});

test("keeps the longest exhausted Linear budget reset (epoch milliseconds) or Retry-After", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  try {
    const headers = { "retry-after": new Date(1_800_000_120_000).toUTCString(),
      "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": "1800000310000",
      "x-ratelimit-complexity-remaining": "500", "x-ratelimit-complexity-reset": "1800000999999" };
    expect(await read(new Response(null, { status: 429, headers }))).toEqual({ kind: "rate_limited", retryAfterMs: 310_000 });
    expect(await read(new Response(null, { status: 429, headers: { "retry-after": headers["retry-after"] } })))
      .toEqual({ kind: "rate_limited", retryAfterMs: 120_000 });
    expect(await read(new Response(null, { status: 429, headers: { "retry-after": "nonsense" } })))
      .toEqual({ kind: "rate_limited" });
  } finally { clock.mockRestore(); }
});

test("distinguishes expired credentials from other failures and discards their details", async () => {
  expect(await read(new Response("private diagnostic", { status: 401 }))).toEqual({ kind: "unauthorized" });
  expect(await read(Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] })))
    .toEqual({ kind: "unauthorized" });
  expect(await read(Response.json({ ...page, errors: [{ message: "private diagnostic" }] }))).toEqual({ kind: "transient" });
  expect(await read(new Response("private diagnostic", { status: 503 }))).toEqual({ kind: "transient" });
  expect(await read(Response.redirect("https://example.invalid/"))).toEqual({ kind: "transient" });
  expect(await read(new Response(JSON.stringify(page)))).toEqual({ kind: "transient" });
  expect(await linearHttpReader(async () => { throw Error("private transport detail"); })(scope, "fixture-access"))
    .toEqual({ kind: "transient" });
});

test.each([200, 400])("cancels oversized streamed JSON at HTTP %i without a content length", async status => {
  let cancelled = false;
  const body = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(128 * 1024)); },
    cancel() { cancelled = true; } });
  expect(await read(new Response(body, { status, headers: { "content-type": "application/json" } })))
    .toEqual({ kind: "transient" });
  expect(cancelled).toBe(true);
});

test("a saved personal API key reads issues with Linear's bare key header", async () => {
  const key = "lin_api_" + "Fixture0".repeat(5);
  const requests: Request[] = [];
  await linearHttpReader(async request => { requests.push(request); return Response.json(page); })(scope, key);
  expect(requests[0].headers.get("authorization")).toBe(key);
});
