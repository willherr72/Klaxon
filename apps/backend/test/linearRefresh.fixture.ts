// Installed only in the disposable function tree. All responses are constructed locally.
export async function fixtureLinearFetch(request: Request): Promise<Response> {
  if (request.method !== "POST" || request.url !== "https://api.linear.app/graphql" || request.redirect !== "error") {
    throw Error("Unexpected Linear request");
  }
  const bearer = request.headers.get("authorization");
  if (bearer !== "Bearer inert-local-provider-fixture" &&
      !(bearer === "Bearer fixture-access-third" && process.env.KLAXON_FIXTURE_REVOKE_LINEAR_ACCESS !== "true") &&
      !(bearer === "Bearer fixture-access-second" && process.env.KLAXON_FIXTURE_REJECT_LINEAR_SUCCESSOR !== "true")) {
    return new Response(null, { status: 401 });
  }
  const { query, variables } = await request.json();
  const team = variables?.filter?.team?.id?.eq;
  if (!["maintenance", "field"].includes(team) || variables.first !== 50 || !query.includes("assignedIssues") ||
      /\b(?:mutation|subscription|description|comments)\b/.test(query)) throw Error("Unexpected Linear selection");
  if (team === "field") {
    return Response.json({ errors: [{ extensions: { code: "RATELIMITED" } }] },
      { status: 400, headers: { "Retry-After": "180" } });
  }
  const after = variables.after;
  if (after !== null && after !== "fixture-next-page") throw Error("Unexpected Linear cursor");
  if (after !== null && process.env.KLAXON_FIXTURE_DEFER_LINEAR_CONTINUATION === "true") {
    return new Response(null, { status: 429, headers: { "Retry-After": "180" } });
  }
  const sample = (id: string, title: string, state: string, updatedAt: string) => ({
    id, identifier: id.toUpperCase(), title, state: { name: state }, updatedAt,
    team: { id: team }, assignee: { id: "technician" }, archivedAt: null, completedAt: null,
    canceledAt: null, priority: 2, dueDate: null, url: "https://linear.app/fixture/issue/" + id,
  });
  const first = after === null;
  return Response.json({ data: { viewer: { id: "technician", assignedIssues: {
    nodes: first ? [sample("fix-19", "Inspect intake seal", "Open", "2028-02-01T09:00:00Z")] :
      [sample("fix-19", "Inspect intake seal", "In progress", "2028-02-01T12:00:00Z"),
        sample("fix-20", "Check spare coupling", "Open", "2028-02-01T10:00:00Z")],
    pageInfo: { hasNextPage: first, endCursor: first ? "fixture-next-page" : "fixture-last-edge" },
  } } } });
}
