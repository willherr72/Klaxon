import { describe, expect, it } from "vitest";
import { makeGithubPrReader } from "../convex/model/githubPrHttp";

const target = { repository: "Test-Org/demo", number: 7 };
const pr = {
  number: 7,
  url: "https://github.com/test-org/demo/pull/7",
  updatedAt: "2026-11-27T10:00:00Z",
  state: "OPEN",
  reviewDecision: null,
  isDraft: false,
  author: { __typename: "User", databaseId: 1 },
  labels: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  latestReviews: { nodes: [] },
  comments: { nodes: [] },
};
const quiet = { draft: false, queued: false, approved: false, feedback: false };
const observed = {
  number: 7, url: "https://github.com/test-org/demo/pull/7", updatedAt: "2026-11-27T10:00:00Z",
  state: "OPEN", reviewDecision: null, lane: quiet,
};
const envelope = (value: unknown) => ({ data: { repository: { pullRequest: value } } });
const read = (response: Response) => makeGithubPrReader(async () => response)(target, "fixture-only");
const head = "a".repeat(40);
const commitNode = (statusCheckRollup: unknown, oid = head) => ({ commit: { oid, statusCheckRollup } });
const withChecks = (nodes: unknown[], headRefOid = head) => ({ ...pr, headRefOid, commits: { nodes } });
const checksTarget = { ...target, includeChecks: true };
const readChecks = (body: unknown) => makeGithubPrReader(async () => Response.json(body))(checksTarget, "fixture-only");

describe("one linked GitHub pull request", () => {
  it("makes one fixed-origin read with bounded fields and returns only the projection", async () => {
    const requests: Request[] = [];
    const reader = makeGithubPrReader(async (request: Request) => {
      requests.push(request);
      return Response.json(envelope({ ...withChecks([commitNode({ state: "FAILURE" })]), body: "private fixture" }));
    });
    expect(await reader(target, "fixture-only")).toStrictEqual({ kind: "success", observation: observed });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toBe("https://api.github.com/graphql");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(request.credentials).toBe("omit");
    expect(request.headers.get("authorization")).toBe("Bearer fixture-only");
    const { query, variables } = await request.json();
    expect(variables).toEqual({ owner: "Test-Org", name: "demo", number: 7 });
    expect(query.replace(/\s+/g, " ")).toMatch(/pullRequest\(number: \$number\) \{ number url updatedAt state reviewDecision isDraft /);
    expect(query).not.toMatch(/mutation|body|checks|headRefOid|commits|login|email|message|fixture-only|Test-Org/i);
    // Actors are read only as an account type and numeric ID.
    expect(query.match(/author \{[^}]*\}/g)).toEqual(Array(4).fill("author { __typename ... on User { databaseId }"));
  });

  it("requests only the aggregate on one commit when checks are authorized", async () => {
    const requests: Request[] = [];
    const reader = makeGithubPrReader(async request => {
      requests.push(request);
      return Response.json(envelope(withChecks([commitNode(null)])));
    });
    await reader(checksTarget, "fixture-only");
    expect(requests).toHaveLength(1);
    const { query, variables } = await requests[0].json();
    expect(variables).toEqual({ owner: "Test-Org", name: "demo", number: 7 });
    expect(query).toContain("headRefOid");
    expect(query.replace(/\s+/g, " ")).toMatch(/commits\(last: 1\) \{ nodes \{ commit \{ oid statusCheckRollup \{ state \} \} \} \}/);
    expect(query).not.toMatch(/contexts|checkRun|checkSuite|workflow|login|message|body|mutation/i);
  });

  it.each([
    ["SUCCESS", "passed"], ["FAILURE", "failed"], ["ERROR", "failed"],
    ["EXPECTED", "pending"], ["PENDING", "pending"], [null, null],
  ])("projects head rollup %s as %s with its verified commit ID", async (state, checks) => {
    const rollup = state === null ? null : { state, contexts: "private fixture" };
    const headRefOid = "12ab34CD".repeat(5);
    expect(await readChecks(envelope(withChecks([commitNode(rollup, headRefOid)], headRefOid)))).toStrictEqual({
      kind: "success", observation: { ...observed, checks, headOid: "12ab34cd".repeat(5) },
    });
  });

  it.each([
    ["missing commit selection", pr],
    ["empty commit connection", withChecks([])],
    ["null node", withChecks([null])],
    ["multiple nodes", withChecks([commitNode(null), commitNode(null)])],
    ["missing commit", withChecks([{}])],
    ["missing head oid", { ...withChecks([commitNode(null)]), headRefOid: undefined }],
    ["missing commit oid", withChecks([{ commit: { statusCheckRollup: null } }])],
    ["invalid oid", withChecks([commitNode(null, "abc")], "abc")],
    ["stale rollup", withChecks([commitNode({ state: "SUCCESS" }, "b".repeat(40))])],
    ["stale null", withChecks([commitNode(null, "b".repeat(40))])],
    ["omitted rollup", withChecks([commitNode(undefined)])],
    ["missing rollup state", withChecks([commitNode({})])],
    ["unknown rollup state", withChecks([commitNode({ state: "NEUTRAL" })])],
  ])("declines checks with %s", async (_reason, value) => {
    expect(await readChecks(envelope(value))).toEqual({ kind: "unavailable" });
  });

  it("retains the failure category for partial checks responses with an apparent null rollup", async () => {
    const body = envelope(withChecks([commitNode(null)]));
    expect(await readChecks({ ...body, errors: [{ message: "private fixture" }] })).toEqual({ kind: "unavailable" });
    expect(await readChecks({ ...body, errors: [{ type: "RATE_LIMITED" }] })).toEqual({ kind: "rate_limited" });
    expect(await readChecks({ ...body, hasNext: true })).toEqual({ kind: "unavailable" });
  });

  it.each([{...target,repository:"../extra"}, {...target,number:0}, {...target,number:2**31}])(
    "rejects an invalid target before sending", async invalid => {
      let calls = 0;
      const reader = makeGithubPrReader(async () => { calls++; return Response.json(envelope(pr)); });
      expect((await reader(invalid, "fixture-only")).kind).not.toBe("success");
      expect(calls).toBe(0);
    });

  it.each([
    null,
    { ...pr, number: 8 },
    { ...pr, url: "https://github.com/other/demo/pull/7" },
    { ...pr, state: "UNKNOWN" },
    { ...pr, reviewDecision: undefined },
    { ...pr, reviewDecision: "PENDING" },
    { ...pr, updatedAt: "1969-12-31T23:59:59Z" },
    { ...pr, updatedAt: "2026-02-30T01:00:00Z" },
  ])("declines incomplete or mismatched metadata", async value => {
    expect(await read(Response.json(envelope(value)))).toEqual({ kind: "unavailable" });
  });

  it("preserves the rate limit even when partial data accompanies GraphQL errors", async () => {
    expect(await read(Response.json({...envelope(pr), errors:[{type:"RATE_LIMITED",message:"private fixture"}]},
      {headers:{"retry-after":"90"}}))).toEqual({kind:"rate_limited",retryAfterMs:90_000});
    expect((await read(Response.json({...envelope(pr),errors:[{message:"private fixture"}]}))).kind).not.toBe("success");
  });

  it("requires the complete query result even if a pending incremental result already includes visible fields", async () => {
    expect((await read(Response.json({...envelope(pr), hasNext:true}))).kind).not.toBe("success");
  });

  it("recognizes throttling on HTTP 403 and 429, and separates a missing PR from bad credentials", async () => {
    expect(await read(new Response(null,{status:403,headers:{"x-ratelimit-remaining":"0","retry-after":"120"}})))
      .toEqual({kind:"rate_limited",retryAfterMs:120_000});
    expect(await read(new Response(null,{status:429}))).toEqual({kind:"rate_limited"});
    expect(await read(new Response(null,{status:404}))).toEqual({kind:"unavailable"});
    expect(await read(new Response(null,{status:401}))).toEqual({kind:"unauthorized"});
  });

  it("honors the longer reset window when GitHub's remaining budget is zero", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 480;
    const before = Date.now();
    const result = await read(new Response(null, { status: 403, headers: {
      "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset), "retry-after": "30",
    } }));
    expect(result.kind).toBe("rate_limited");
    if (result.kind !== "rate_limited") throw Error("Expected throttling");
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(reset * 1000 - Date.now());
    expect(result.retryAfterMs).toBeLessThanOrEqual(reset * 1000 - before);
  });

  it("only returns a category for provider and transport failures", async () => {
    const reader = makeGithubPrReader(async () => { throw Error("Private fixture diagnostic"); });
    expect(await reader(target, "fixture-only")).toEqual({kind:"transient"});
    expect(await read(new Response("Private fixture diagnostic",{status:502}))).toEqual({kind:"transient"});
    expect(await read(new Response("Denied",{status:403}))).toEqual({kind:"unavailable"});
    expect(await read(new Response(JSON.stringify(envelope(pr)),{headers:{"content-type":"text/html"}})))
      .toEqual({kind:"transient"});
  });

  it("bounds streamed response bodies even when no length is advertised", async () => {
    let cancelled = false;
    const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(65_537)); },
      cancel() { cancelled = true; } });
    expect((await read(new Response(stream,{headers:{"content-type":"application/json"}}))).kind).not.toBe("success");
    expect(cancelled).toBe(true);
  });
  describe("MergeLane lane facts", () => {
    const user = (databaseId: number) => ({ __typename: "User", databaseId });
    const bot = { __typename: "Bot" };
    const lane = async (value: Record<string, unknown>) => {
      const result = await read(Response.json(envelope({ ...pr, ...value })));
      return result.kind === "success" ? result.observation.lane : result;
    };

    it("finds the merge queue label in any case", async () => {
      expect(await lane({ labels: { nodes: [{ name: "bug" }, { name: "Mergify-Queue" }] } })).toEqual({ ...quiet, queued: true });
      expect(await lane({ labels: { nodes: [{ name: "mergify-queued" }] } })).toEqual(quiet);
    });

    it("counts approval only from another human with no outstanding changes requested", async () => {
      const approval = (author: unknown) => ({ state: "APPROVED", author });
      expect(await lane({ latestOpinionatedReviews: { nodes: [approval(user(2))] } }))
        .toEqual({ ...quiet, approved: true, feedback: true });
      expect(await lane({ latestOpinionatedReviews: { nodes: [approval(user(1)), approval(bot), approval(null)] } })).toEqual(quiet);
      expect(await lane({ latestOpinionatedReviews: { nodes: [approval(user(2)), { state: "CHANGES_REQUESTED", author: user(3) }] } }))
        .toEqual({ ...quiet, feedback: true });
    });

    it("treats a review or conversation comment from another human as feedback", async () => {
      expect(await lane({ latestReviews: { nodes: [{ author: user(4) }] } })).toEqual({ ...quiet, feedback: true });
      expect(await lane({ comments: { nodes: [{ author: user(5) }] } })).toEqual({ ...quiet, feedback: true });
      expect(await lane({ comments: { nodes: [{ author: user(1) }, { author: bot }] }, latestReviews: { nodes: [{ author: user(1) }] } }))
        .toEqual(quiet);
    });

    it("counts every human when the author's account was deleted, and reports drafts", async () => {
      expect(await lane({ author: null, isDraft: true, comments: { nodes: [{ author: user(1) }] } }))
        .toEqual({ ...quiet, draft: true, feedback: true });
    });

    it("judges feedback from reviews alone when only conversation comments are withheld", async () => {
      const body = envelope({ ...pr, comments: null, latestReviews: { nodes: [{ author: user(6) }] } });
      const withheld = { ...body, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "comments"] }] };
      expect(await read(Response.json(withheld))).toStrictEqual({ kind: "success",
        observation: { ...observed, lane: { ...quiet, feedback: true } } });
      const elsewhere = { ...body, errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "labels"] }] };
      expect(await read(Response.json(elsewhere))).toEqual({ kind: "unavailable" });
      expect(await read(Response.json(envelope({ ...pr, comments: null })))).toEqual({ kind: "unavailable" });
    });

    it.each([
      ["missing draft flag", { isDraft: undefined }],
      ["malformed author", { author: { __typename: "User" } }],
      ["missing labels", { labels: undefined }],
      ["label without a name", { labels: { nodes: [{}] } }],
      ["too many labels", { labels: { nodes: Array(31).fill({ name: "x" }) } }],
      ["review without a state", { latestOpinionatedReviews: { nodes: [{ author: bot }] } }],
      ["malformed comment author", { comments: { nodes: [{ author: { databaseId: 2 } }] } }],
    ])("declines a read with %s", async (_reason, value) => {
      expect(await lane(value)).toEqual({ kind: "unavailable" });
    });
  });
});
