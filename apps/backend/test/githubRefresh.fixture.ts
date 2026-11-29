// Only copied into the disposable Convex backend. Every request is answered in memory.
export async function fixtureGithubFetch(request: Request): Promise<Response> {
  const firstExpiry = Number(process.env.KLAXON_FIXTURE_GITHUB_FIRST_EXPIRES_AT ?? 0);
  const expectedToken = firstExpiry > 0 && Date.now() >= firstExpiry ? "inert-renewed-provider-fixture" : "inert-local-provider-fixture";
  if (request.url !== "https://api.github.com/graphql" || request.method !== "POST" ||
      request.redirect !== "error" || request.headers.get("authorization") !== "Bearer " + expectedToken) {
    throw Error("Unexpected pull request transport");
  }
  const { query, variables } = await request.json();
  const expectedQuery = "query KlaxonPullRequest($owner: String!, $name: String!, $number: Int!) { " +
    "repository(owner: $owner, name: $name) { pullRequest(number: $number) { number url updatedAt state reviewDecision } } }";
  if (variables?.owner !== "fixture-org" || variables.name !== "planner" || typeof query !== "string") {
    throw Error("Unexpected pull request or requested fields");
  }
  if ([73, 74, 75].includes(variables.number)) {
    const projection = "headRefOid commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}";
    const expected = expectedQuery.replace("reviewDecision", "reviewDecision " + projection);
    if (query.replace(/\s+/g, "") !== expected.replace(/\s+/g, "")) throw Error("Expected a head-bound check rollup");
    const headRefOid = "a".repeat(40);
    const build = variables.number === 73 ? process.env.KLAXON_GITHUB_FIXTURE_BUILD : undefined;
    const oid = variables.number === 75 || build === "mismatched" ? "b".repeat(40) : headRefOid;
    const statusCheckRollup = variables.number === 74 ? null : { state: build === "passed" ? "SUCCESS" : "FAILURE" };
    return Response.json({ data: { repository: { pullRequest: {
      number: variables.number, url: "https://github.com/fixture-org/planner/pull/" + variables.number,
      updatedAt: "2026-01-08T17:30:00.000Z", state: "OPEN", reviewDecision: "APPROVED", headRefOid,
      commits: { nodes: [{ commit: { oid, statusCheckRollup } }] },
    } } } });
  }
  if (query.trim().replace(/\s+/g, " ") !== expectedQuery) throw Error("Expected a PR-only query");
  if (variables.number === 72) {
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }
  if (variables.number !== 71) throw Error("Unexpected pull request number");
  return Response.json({ data: { repository: { pullRequest: {
    number: 71, url: "https://github.com/fixture-org/planner/pull/71", updatedAt: "2026-01-08T17:30:00.000Z",
    state: "MERGED", reviewDecision: "APPROVED",
  } } } });
}
