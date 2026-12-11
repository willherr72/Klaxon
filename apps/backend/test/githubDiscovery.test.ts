import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { maxCreatedPerRun, queueGithubDiscovery } from "../convex/model/githubDiscovery";
import { applyTaskDomainCommand } from "../convex/model/taskDomain";
import { sealProviderTokens, type ProviderTokens } from "../convex/model/providerTokens";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
const provider = vi.hoisted(() => ({ renew: vi.fn(), fetch: vi.fn() }));
vi.mock("../convex/model/githubOAuth", () => ({
  githubOAuthConfig: () => ({}), renewGithubInstallation: provider.renew,
  githubRenewalFailure: (error: { kind?: string }) => ({ kind: error.kind ?? "transient" }),
}));
// The real reader and parser, answered in memory. Nothing reaches GitHub.
vi.mock("../convex/model/githubDiscoveryHttp", async importOriginal => {
  const actual = await importOriginal<typeof import("../convex/model/githubDiscoveryHttp")>();
  return { ...actual, makeGithubDiscoveryReader: () => actual.makeGithubDiscoveryReader(request => provider.fetch(request)) };
});
vi.mock("../convex/model/githubPrHttp", async importOriginal => {
  const actual = await importOriginal<typeof import("../convex/model/githubPrHttp")>();
  return { ...actual, makeGithubPrBatchReader: () => actual.makeGithubPrBatchReader(request => provider.fetch(request)) };
});

const repository = "Fixture/Planner";
const me = 901, someoneElse = 555;
const proof = { appId: "73", clientId: "client", installationId: "83", userId: me, login: "owner",
  repositories: [{ name: repository.toLowerCase(), id: 934 }] };
const live = (): ProviderTokens => ({ accessToken: "current", expiresAt: Date.now() + 3_600_000, githubInstallation: proof });
const run = anyApi.githubDiscoveryAction.run;
const api = anyApi.githubDiscovery;

type Node = Record<string, unknown>;
function pr(number: number, { author = me as number | null | "bot", title = "PR " + number } = {}): Node {
  return { __typename: "PullRequest", number, url: "https://github.com/" + repository + "/pull/" + number, title,
    updatedAt: "2026-11-30T10:00:00Z",
    author: author === null ? null : author === "bot" ? { __typename: "Bot" } : { __typename: "User", databaseId: author } };
}
const page = (...nodes: Node[]) => Response.json({ data: { search: { nodes } } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-11-30T12:00:00Z"));
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  provider.renew.mockReset();
  provider.fetch.mockReset();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function fixture(tokens: ProviderTokens = live(), accountId = proof.installationId) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/githubDiscovery.ts": () => import("../convex/githubDiscovery"),
    "../convex/githubDiscoveryAction.ts": () => import("../convex/githubDiscoveryAction"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
    "../convex/githubPrBatch.ts": () => import("../convex/githubPrBatch"),
    "../convex/githubPrBatchAction.ts": () => import("../convex/githubPrBatchAction"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/pullRequests.ts": () => import("../convex/pullRequests"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
  } });
  const h = await t.run(async ({ db }) => {
    const ownerId = await db.insert("users", {});
    const readerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, ownerId))._id;
    await db.insert("memberships", { ...recordVersion, publicId: "reader", workspaceId, userId: readerId, role: "reader" });
    const connectionId = await db.insert("integrationConnections", { workspaceId, ...recordVersion, userId: ownerId,
      provider: "github", state: "active", scopeIds: [repository], accountId, publicId: "github",
      requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"] });
    const binding = (await db.get(connectionId))!;
    const secretId = await db.insert("integrationSecrets", { connectionId, revision: 1, ...await sealProviderTokens(binding, 1, tokens) });
    await db.patch(connectionId, { secretRef: secretId });
    const checkpointId = await db.insert("syncCheckpoints", { workspaceId, ...recordVersion, connectionId, publicId: "checkpoint",
      stream: "github:auto:" + repository, githubCadence: { ownerId, revision: 1, connectionRevision: 1, intervalHours: 6 } });
    return { ownerId, readerId, workspaceId, connectionId, secretId, checkpointId, binding };
  });
  const owner = t.withIdentity({ subject: h.ownerId });
  const queue = () => t.run(async ctx => queueGithubDiscovery(ctx, (await ctx.db.get(h.connectionId))!, repository, h.checkpointId));
  const job = async () => {
    const discovery = (await t.run(({ db }) => db.get(h.checkpointId)))!.githubDiscovery!;
    return { checkpointId: h.checkpointId, operationId: discovery.operationId! };
  };
  /** Queue one run, as opening Pull requests does, and execute its action to completion. */
  const discover = async () => {
    expect(await queue()).toBe(true);
    await t.action(run, await job());
  };
  const tasks = () => t.run(({ db }) => db.query("tasks").collect());
  const links = () => t.run(({ db }) => db.query("externalLinks").collect());
  const events = () => t.run(({ db }) => db.query("activityEvents").collect());
  const seen = () => t.run(({ db }) => db.query("githubDiscoveredPullRequests").collect());
  const discovery = async () => (await t.run(({ db }) => db.get(h.checkpointId)))!.githubDiscovery;
  const connection = () => t.run(({ db }) => db.get(h.connectionId));
  const status = () => owner.query(api.status, { workspaceId: h.workspaceId, publicId: "github" });
  const setEnabled = (enabled: boolean, as = owner) => as.mutation(api.setEnabled, { workspaceId: h.workspaceId, publicId: "github",
    operationId: crypto.randomUUID(), expectedRevision: 1, enabled });
  return { ...h, t, owner, queue, job, discover, tasks, links, events, seen, discovery, connection, status, setEnabled };
}

test("each open PR the owner wrote becomes one Inbox task with a reference link and activity; others are ignored", async () => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(
    pr(11, { title: "Ship\u0000 the\nplanner" }),
    // A search result by someone else is still checked by author ID and ignored.
    pr(12, { author: someoneElse }),
    pr(13, { author: someoneElse }),
    pr(14, { author: "bot" }),
    pr(15, { author: null }),
  ));
  await h.discover();
  const request: Request = provider.fetch.mock.calls[0][0];
  expect(request.headers.get("authorization")).toBe("Bearer current");
  const { query, variables } = await request.json();
  // GitHub's search returns every open PR the owner wrote in the repository, however old.
  expect(variables).toEqual({ search: "repo:Fixture/Planner is:pr is:open author:owner" });
  expect(query).toMatch(/search\(query: \$search, type: ISSUE, first: 100\)/);
  expect(query).not.toMatch(/\b(body|bodyText|comments|files|diff|login)\b/);

  const tasks = await h.tasks();
  expect(tasks.map(task => task.title).sort()).toEqual(["Ship the planner"]);
  for (const task of tasks) {
    expect(task).toMatchObject({ status: "inbox", revision: 1, source: { kind: "integration", connectionId: h.connectionId } });
    expect(task.description).toBeUndefined();
  }
  const links = await h.links();
  expect(links.map(link => link.githubPrKey).sort()).toEqual(["fixture/planner#11"]);
  for (const link of links) {
    expect(link).toMatchObject({ provider: "url", relationship: "reference", revision: 1 });
    expect(link.connectionId).toBeUndefined();
    expect(link.removedAt).toBeUndefined();
    expect(link.githubRefreshJob).toBeUndefined();
  }
  // One batched read of the repository is queued to fill in the new task's status.
  expect((await h.t.run(({ db }) => db.get(h.checkpointId)))!.githubBatch).toMatchObject({ ownerId: h.ownerId, connectionRevision: 1,
    operationId: expect.any(String) });
  expect(links.find(link => link.githubPrKey === "fixture/planner#11")).toMatchObject({
    canonicalUrl: "https://github.com/Fixture/Planner/pull/11", label: "Fixture/Planner#11" });
  const events = await h.events();
  expect(events).toHaveLength(1);
  for (const event of events) {
    expect(event).toMatchObject({ action: "github.pr_discovered", origin: "integration", outcome: "applied",
      actor: { kind: "integration", connectionId: h.connectionId }, target: { kind: "task" }, afterRevision: 1 });
  }
  expect(await h.discovery()).toMatchObject({ lastResult: "success", lastCreated: 1 });
  expect((await h.discovery())!.operationId).toBeUndefined();
  // The workspace PR view lists it, unverified until the queued refresh confirms it.
  const view = await h.owner.query(anyApi.pullRequests.list, { workspaceId: h.workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(view.page.map((row: { reference: string }) => row.reference).sort()).toEqual(["Fixture/Planner#11"]);
  expect(await h.status()).toEqual({ enabled: true, repositories: [{ repository, running: false, lastResult: "success",
    lastResultAt: expect.any(Number), lastCreated: 1 }] });
});

test("a discovered PR task is listed on Pull requests but kept out of the Backlog and its count", async () => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(pr(21), pr(22)));
  await h.discover();
  await h.t.run(async ({ db }) => { await applyTaskDomainCommand(db, h.workspaceId,
    { kind: "task.create", publicId: "mine", title: "Written by hand", status: "inbox" }); });
  expect((await h.tasks()).filter(task => task.tracksPullRequest).map(task => task.title).sort())
    .toEqual(["PR 21", "PR 22"]);
  const pageOpts = { cursor: null, numItems: 10 };
  const list = (kind: "backlog" | "rankedStatus") => h.owner.query(anyApi.tasks.list,
    { workspaceId: h.workspaceId, filter: { kind, status: "inbox" }, paginationOpts: pageOpts });
  expect((await list("backlog")).page.map((task: { title: string }) => task.title)).toEqual(["Written by hand"]);
  expect((await list("rankedStatus")).page).toHaveLength(3);
  expect(await h.owner.query(anyApi.agenda.navCounts, { workspaceId: h.workspaceId }))
    .toEqual({ inbox: { count: 1, partial: false }, waiting: { count: 0, partial: false } });
  const view = await h.owner.query(anyApi.pullRequests.list, { workspaceId: h.workspaceId, paginationOpts: pageOpts });
  expect(view.page).toHaveLength(2);

  // Tasks discovered before the marker existed leave the Backlog once the backfill runs; revisions are kept.
  await h.t.run(async ({ db }) => { for (const task of await db.query("tasks").collect()) await db.patch(task._id, { tracksPullRequest: undefined }); });
  expect((await list("backlog")).page).toHaveLength(3);
  const backfill = (cursor: string | null) => h.t.mutation(anyApi.githubDiscovery.backfillTrackedPullRequests,
    { workspaceId: h.workspaceId, cursor });
  expect(await backfill(null)).toMatchObject({ updated: 2, isDone: true });
  expect(await backfill(null)).toMatchObject({ updated: 0, isDone: true });
  expect((await list("backlog")).page.map((task: { title: string }) => task.title)).toEqual(["Written by hand"]);
  for (const task of await h.tasks()) expect(task.revision).toBe(1);
});

test("a personal access token connection decides relevance by the GitHub user verified at connect time", async () => {
  const h = await fixture({ accessToken: "github_pat_fixture", githubUser: { id: me, login: "Owner" } }, "owner");
  provider.fetch.mockImplementation(async () => page(pr(21), pr(22, { author: someoneElse }), pr(23, { author: someoneElse })));
  await h.discover();
  const request = provider.fetch.mock.calls[0][0] as Request;
  expect(request.headers.get("authorization")).toBe("Bearer github_pat_fixture");
  expect((await request.json()).variables).toEqual({ search: "repo:Fixture/Planner is:pr is:open author:Owner" });
  expect((await h.tasks()).map(task => task.title).sort()).toEqual(["PR 21"]);
  expect(provider.renew).not.toHaveBeenCalled();
});

test("a second run over the same PRs is idempotent", async () => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(pr(21), pr(22)));
  await h.discover();
  const [tasks, links, events, seen] = [await h.tasks(), await h.links(), await h.events(), await h.seen()];
  expect(tasks).toHaveLength(2);
  await h.discover();
  expect(provider.fetch).toHaveBeenCalledTimes(2);
  expect(await h.tasks()).toEqual(tasks);
  expect((await h.links()).map(({ _id }) => _id)).toEqual(links.map(({ _id }) => _id));
  expect(await h.events()).toEqual(events);
  expect(await h.seen()).toEqual(seen);
  expect(await h.discovery()).toMatchObject({ lastResult: "success", lastCreated: 0 });
});

test("a PR already linked anywhere in the workspace, including a legacy unkeyed link, is not duplicated", async () => {
  const h = await fixture();
  await h.t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(h.workspaceId, "manual"));
    await db.insert("externalLinks", { ...recordVersion, workspaceId: h.workspaceId, taskId, publicId: "keyed", provider: "url",
      relationship: "reference", canonicalUrl: "https://github.com/Fixture/Planner/pull/31", githubPrKey: "fixture/planner#31" });
    // Saved before the derived PR key existed.
    await db.insert("externalLinks", { ...recordVersion, workspaceId: h.workspaceId, taskId, publicId: "legacy", provider: "url",
      relationship: "reference", canonicalUrl: "https://github.com/fixture/planner/pull/32" });
  });
  provider.fetch.mockImplementation(async () => page(pr(31), pr(32), pr(33)));
  await h.discover();
  expect((await h.tasks()).map(task => task.title).sort()).toEqual(["PR 33", "manual"]);
  expect((await h.seen()).map(({ key, disposition }) => [key, disposition]).sort()).toEqual([
    ["fixture/planner#31", "existing"], ["fixture/planner#32", "existing"], ["fixture/planner#33", "created"]]);
});

test.each(["task archived", "link removed"] as const)("a dismissed PR (%s) is not recreated", async dismissal => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(pr(41)));
  await h.discover();
  const [task] = await h.tasks();
  const [link] = await h.links();
  if (dismissal === "task archived") {
    await h.t.run(({ db }) => applyTaskDomainCommand(db, h.workspaceId, { kind: "task.archive", publicId: task.publicId, expectedRevision: 1 }));
  } else {
    await h.owner.mutation(anyApi.links.apply, { workspaceId: h.workspaceId, taskId: task._id, operationId: crypto.randomUUID(),
      command: { kind: "link.remove", publicId: link.publicId, expectedRevision: link.revision } });
    expect((await h.links())[0].removedAt).toBeGreaterThan(0);
    expect((await h.links())[0].githubPrKey).toBeUndefined();
  }
  await h.discover();
  expect(provider.fetch).toHaveBeenCalledTimes(2);
  expect(await h.tasks()).toHaveLength(1);
  expect(await h.links()).toHaveLength(1);
  if (dismissal === "task archived") expect((await h.tasks())[0].status).toBe("archived");
});

test.each(["paused", "revoked", "revision", "disabled", "legacy run", "not owner"] as const)(
  "a run whose authorization changes (%s) reads or writes nothing", async change => {
    const h = await fixture();
    provider.fetch.mockImplementation(async () => page(pr(51)));
    expect(await h.queue()).toBe(true);
    const job = await h.job();
    await h.t.run(async ({ db }) => {
      if (change === "paused") await db.patch(h.connectionId, { state: "paused", revision: 2 });
      if (change === "revoked") await db.patch(h.connectionId, { state: "disconnected", revision: 2, secretRef: undefined });
      if (change === "revision") await db.patch(h.connectionId, { revision: 2 });
      // A run queued by the retired hourly schedule carries its revision and is not finished.
      if (change === "legacy run") {
        const row = (await db.get(h.checkpointId))!;
        await db.patch(h.checkpointId, { githubDiscovery: { ...row.githubDiscovery!, cadenceRevision: 1 } });
      }
      if (change === "not owner") {
        // The connection's user is no longer the workspace owner.
        const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
          q.eq("workspaceId", h.workspaceId).eq("userId", h.ownerId)).unique();
        await db.patch(membership!._id, { role: "planner" });
      }
    });
    if (change === "disabled") await h.setEnabled(false);
    await h.t.action(run, job);
    expect(provider.fetch).not.toHaveBeenCalled();
    expect(await h.tasks()).toHaveLength(0);
    expect(await h.seen()).toHaveLength(0);
    expect((await h.discovery())!.operationId).toBeUndefined();
    // A new revision or a released legacy run may be read again under the current grant.
    expect(await h.queue()).toBe(change === "revision" || change === "legacy run");
  });

test.each(["revision", "disabled"] as const)("a response arriving after a %s change publishes nothing", async change => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const job = await h.job();
  const prepared = await h.t.mutation(api.start, job);
  expect(prepared).toMatchObject({ repository });
  if (change === "revision") await h.t.run(({ db }) => db.patch(h.connectionId, { revision: 2 }));
  else await h.setEnabled(false);
  const records = [{ number: 61, url: "https://github.com/Fixture/Planner/pull/61", title: "Late", updatedAt: "2026-11-30T10:00:00Z",
    authorId: me, reviewerIds: [] }];
  expect(await h.t.mutation(api.stillAuthorized, { ...job, grant: prepared.grant })).toBe(false);
  expect((await h.status()).repositories[0].running).toBe(true);
  expect(await h.t.mutation(api.finish, { ...job, grant: prepared.grant, outcome: { kind: "success", records } })).toBeNull();
  expect(await h.tasks()).toHaveLength(0);
  expect(await h.seen()).toHaveLength(0);
  // The withdrawn run frees its lease instead of reporting itself as running until it expires.
  expect((await h.discovery())!.operationId).toBeUndefined();
  expect((await h.status()).repositories[0].running).toBe(false);
});

test("a rate-limited response is recorded even after the run's renewal lease has expired", async () => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const job = await h.job();
  const { grant } = await h.t.mutation(api.start, job);
  const claimId = await h.t.mutation(api.claimRenewal, { ...job, grant });
  expect(typeof claimId).toBe("string");
  vi.setSystemTime(Date.now() + 40_000);
  const started = Date.now();
  expect(await h.t.mutation(api.finish, { ...job, grant, claimId, outcome: { kind: "rate_limited", retryAfterMs: 600_000 } })).toBeNull();
  expect((await h.connection())!.githubRateLimitedUntil).toBeGreaterThanOrEqual(started + 600_000);
  expect(await h.discovery()).toMatchObject({ lastResult: "rate_limited" });
  expect((await h.discovery())!.operationId).toBeUndefined();
  expect(await h.queue()).toBe(false);
});

test("a title cut at the length limit never splits a character, and the rest of the page is still created", async () => {
  const h = await fixture();
  const straddling = "a".repeat(255) + "\u{1F680}" + " tail";
  provider.fetch.mockImplementation(async () => page(pr(201, { title: straddling }), pr(202, { title: "lone \uD800 surrogate" }), pr(203)));
  await h.discover();
  expect(await h.discovery()).toMatchObject({ lastResult: "success", lastCreated: 3 });
  const titles = (await h.tasks()).map(task => task.title);
  expect(titles).toHaveLength(3);
  for (const title of titles) expect(/\p{Cs}/u.test(title)).toBe(false);
  expect(titles).toContain("a".repeat(255) + "\u{1F680}");
  expect(titles).toContain("lone surrogate");
});

test.each([
  ["429 retry-after", () => new Response(null, { status: 429, headers: { "Retry-After": "120" } }), 120_000],
  ["403 secondary limit", () => new Response(null, { status: 403, headers: { "Retry-After": "300" } }), 300_000],
  ["GraphQL RATE_LIMITED", () => Response.json({ errors: [{ type: "RATE_LIMITED", message: "slow down" }] },
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-11-30T12:10:00Z") / 1000) } }), 600_000],
] as const)("a rate-limit response (%s) records connection backoff and writes nothing", async (_name, response, delay) => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => response());
  const started = Date.now();
  await h.discover();
  const until = (await h.connection())!.githubRateLimitedUntil!;
  expect(until).toBeGreaterThanOrEqual(started + delay);
  expect(until).toBeLessThan(started + delay + 1_000);
  expect(await h.tasks()).toHaveLength(0);
  expect(await h.seen()).toHaveLength(0);
  expect(await h.discovery()).toMatchObject({ lastResult: "rate_limited" });
  // No further discovery reads are queued while the installation is cooling down.
  expect(await h.queue()).toBe(false);
  vi.setSystemTime(until + 1);
  expect(await h.queue()).toBe(true);
});

test.each([
  ["a node with a foreign URL", () => page(pr(71), { ...pr(72), url: "https://github.com/Other/Repo/pull/72" }), "malformed"],
  ["a user author without an ID", () => page(pr(71), { ...pr(72), author: { __typename: "User" } }), "malformed"],
  ["duplicate numbers", () => page(pr(71), pr(71)), "malformed"],
  ["more than 100 nodes", () => page(...Array.from({ length: 101 }, (_, i) => pr(i + 1))), "malformed"],
  ["an issue among the results", () => page(pr(71), { ...pr(72), __typename: "Issue" }), "malformed"],
  ["GraphQL errors beside data", () => Response.json({ data: { search: null }, errors: [{ type: "NOT_FOUND" }] }), "unavailable"],
  ["a non-JSON body", () => new Response("<html>", { headers: { "content-type": "text/html" } }), "transient"],
] as const)("a malformed response (%s) is rejected without partial writes", async (_name, response, result) => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => response());
  await h.discover();
  expect(await h.tasks()).toHaveLength(0);
  expect(await h.links()).toHaveLength(0);
  expect(await h.seen()).toHaveLength(0);
  expect((await h.discovery())!.lastResult).toBe(result);
  expect((await h.discovery())!.operationId).toBeUndefined();
});

test("the mutation rejects a malformed page as a whole even if the transport were bypassed", async () => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const job = await h.job();
  const { grant } = await h.t.mutation(api.start, job);
  const good = { number: 81, url: "https://github.com/Fixture/Planner/pull/81", title: "Good", updatedAt: "2026-11-30T10:00:00Z",
    authorId: me, reviewerIds: [] };
  for (const bad of [{ ...good, number: 82, url: "https://github.com/Fixture/Planner/pull/99" },
    { ...good, number: 82, updatedAt: "yesterday" }, { ...good, number: 82, reviewerIds: Array(11).fill(me) }, good]) {
    await expect(h.t.mutation(api.finish, { ...job, grant, outcome: { kind: "success", records: [good, bad] } }))
      .rejects.toThrow(/INVALID_GITHUB_DISCOVERY/);
  }
  expect(await h.tasks()).toHaveLength(0);
  expect(await h.seen()).toHaveLength(0);
});

test("each run creates at most the per-run cap and the next run continues", async () => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(...Array.from({ length: 15 }, (_, i) => pr(100 + i))));
  await h.discover();
  expect(await h.tasks()).toHaveLength(maxCreatedPerRun);
  expect(maxCreatedPerRun).toBe(10);
  expect(await h.discovery()).toMatchObject({ lastCreated: 10 });
  await h.discover();
  expect(await h.tasks()).toHaveLength(15);
  expect(await h.discovery()).toMatchObject({ lastCreated: 5 });
});

test("discovery is on by default, owner-only to change, and turning it off stops queueing", async () => {
  const h = await fixture();
  expect((await h.status()).enabled).toBe(true);
  await expect(h.setEnabled(false, h.t.withIdentity({ subject: h.readerId }))).rejects.toThrow();
  await expect(h.t.withIdentity({ subject: h.readerId }).query(api.status, { workspaceId: h.workspaceId, publicId: "github" }))
    .rejects.toThrow();
  await h.setEnabled(false);
  expect((await h.status()).enabled).toBe(false);
  expect(await h.queue()).toBe(false);
  // The setting does not touch the connection revision, so link refresh cadences keep running.
  expect((await h.connection())!.revision).toBe(1);
  await h.setEnabled(true);
  expect(await h.queue()).toBe(true);
});

test("opening Pull requests queues one discovery read per repository, and the new task's status arrives by a batched read", async () => {
  const h = await fixture();
  await h.t.run(({ db }) => db.delete(h.checkpointId));
  const refresh = () => h.owner.mutation(anyApi.pullRequests.refreshNow, { workspaceId: h.workspaceId });
  provider.fetch.mockImplementation(async (request: Request) => {
    const { query } = await request.clone().json();
    if (/search\(/.test(query)) return page(pr(71));
    expect(query).toMatch(/p71: pullRequest\(number: 71\)/);
    return Response.json({ data: { repository: { p71: { number: 71, url: "https://github.com/Fixture/Planner/pull/71",
      updatedAt: "2026-11-30T10:00:00Z", state: "OPEN", reviewDecision: null, isDraft: false,
      author: { __typename: "User", databaseId: me }, labels: { nodes: [] }, latestOpinionatedReviews: { nodes: [] },
      latestReviews: { nodes: [] }, comments: { nodes: [] } } } } });
  });
  expect(await refresh()).toEqual({ queued: 1, repositories: 1, recent: 0, off: 0 });
  const jobs = () => h.t.run(({ db }) => db.system.query("_scheduled_functions").collect());
  expect((await jobs()).map(job => job.name).sort()).toEqual(["githubDiscoveryAction:run", "githubPrBatchAction:run"]);
  // Nothing is tracked yet, so the first batched read ends without a request; discovery then creates the task
  // and asks for one more batched read, which fills in the status.
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const [link] = await h.links();
  expect(link.githubPullRequest).toMatchObject({ connectionId: h.connectionId, number: 71, state: "open" });
  expect(provider.fetch).toHaveBeenCalledTimes(2);
  expect(await refresh()).toEqual({ queued: 0, repositories: 0, recent: 1, off: 0 });
});

test("an expired installation token is renewed once under the shared lease before reading", async () => {
  const h = await fixture({ ...live(), accessToken: "expired", expiresAt: Date.now() - 1 });
  provider.renew.mockImplementation(async () => ({ ...live(), accessToken: "successor" }));
  provider.fetch.mockImplementation(async (request: Request) => {
    expect(request.headers.get("authorization")).toBe("Bearer successor");
    return page(pr(91));
  });
  await h.discover();
  expect(provider.renew).toHaveBeenCalledOnce();
  expect((await h.t.run(({ db }) => db.get(h.secretId)))).toMatchObject({ revision: 2 });
  expect((await h.t.run(({ db }) => db.get(h.secretId)))!.githubRenewal).toBeUndefined();
  expect(await h.tasks()).toHaveLength(1);
});

test("purging a disconnected connection forgets its discovered PR keys", async () => {
  const h = await fixture();
  provider.fetch.mockImplementation(async () => page(pr(95)));
  await h.discover();
  expect(await h.seen()).toHaveLength(1);
  const write = (name: string, expectedRevision: number) => h.owner.mutation(anyApi.connections[name], { workspaceId: h.workspaceId,
    publicId: "github", operationId: crypto.randomUUID(), expectedRevision });
  await write("disconnect", 1);
  await write("purgePage", 2);
  expect(await h.seen()).toHaveLength(0);
  // The task and its plain reference link are the owner's and stay, no longer attributed to the purged connection.
  const tasks = await h.tasks();
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ source: { kind: "manual" }, revision: 2, title: "PR 95", status: "inbox" });
  expect((await h.links())[0].removedAt).toBeUndefined();
});

test("a login that is not a plain GitHub login is never put in a search", async () => {
  const { makeGithubDiscoveryReader } = await import("../convex/model/githubDiscoveryHttp");
  const read = makeGithubDiscoveryReader();
  for (const login of ["owner is:closed", "owner repo:Other/Repo", "-owner", ""]) {
    expect(await read(repository, "token", login)).toEqual({ kind: "unavailable" });
  }
  expect(provider.fetch).not.toHaveBeenCalled();
  provider.fetch.mockImplementation(async () => page(pr(1)));
  expect(await read(repository, "token", "Some-User1")).toMatchObject({ kind: "success" });
});
