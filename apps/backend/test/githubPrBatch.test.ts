import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { githubPrKey } from "../convex/model/githubPullRequest";
import { sealProviderTokens, type ProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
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
// The real batched reader and parser, answered in memory. Nothing reaches GitHub.
vi.mock("../convex/model/githubPrHttp", async importOriginal => {
  const actual = await importOriginal<typeof import("../convex/model/githubPrHttp")>();
  return { ...actual, makeGithubPrBatchReader: () => actual.makeGithubPrBatchReader(request => provider.fetch(request)) };
});
vi.mock("../convex/model/githubDiscoveryHttp", async importOriginal => {
  const actual = await importOriginal<typeof import("../convex/model/githubDiscoveryHttp")>();
  return { ...actual, makeGithubDiscoveryReader: () => actual.makeGithubDiscoveryReader(request => provider.fetch(request)) };
});

const minute = 60_000;
const repository = "Team/Test", other = "Team/Other";
const proof = { appId: "73", clientId: "client", installationId: "83", userId: 901, login: "owner",
  repositories: [{ name: repository.toLowerCase(), id: 934 }, { name: other.toLowerCase(), id: 935 }] };
const live = (): ProviderTokens => ({ accessToken: "current", expiresAt: Date.now() + 3_600_000, githubInstallation: proof });

type Node = Record<string, unknown> | null;
function node(repo: string, number: number, { state = "OPEN", updatedAt = "2026-11-30T10:00:00Z", draft = false } = {}): Node {
  return { number, url: "https://github.com/" + repo + "/pull/" + number, updatedAt, state, reviewDecision: null, isDraft: draft,
    author: { __typename: "User", databaseId: 901 }, labels: { nodes: [] }, latestOpinionatedReviews: { nodes: [] },
    latestReviews: { nodes: [] }, comments: { nodes: [] } };
}
/** What GitHub answers, per repository and number; a missing entry is a pull request GitHub cannot find. */
const github = vi.hoisted(() => ({ prs: new Map<string, Node>(), errors: [] as unknown[], status: 200, headers: {} as Record<string, string> }));
const queries: { repository: string; numbers: number[] }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-11-30T12:00:00Z"));
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  github.prs.clear();
  github.errors = [];
  github.status = 200;
  github.headers = {};
  queries.length = 0;
  provider.renew.mockReset();
  provider.fetch.mockReset().mockImplementation(async (request: Request) => {
    const { query, variables } = await request.clone().json();
    // Discovery searches find nothing new in these tests.
    if (/search\(/.test(query)) return Response.json({ data: { search: { nodes: [] } } });
    const repo = variables.owner + "/" + variables.name;
    const numbers = [...query.matchAll(/p(\d+): pullRequest\(number: (\d+)\)/g)].map(match => {
      expect(match[1]).toBe(match[2]);
      return Number(match[1]);
    });
    queries.push({ repository: repo, numbers });
    if (github.status !== 200) return new Response(null, { status: github.status, headers: github.headers });
    const data = Object.fromEntries(numbers.map(number => [ "p" + number, github.prs.get(repo + "#" + number) ?? null ]));
    return Response.json({ data: { repository: data }, ...(github.errors.length && { errors: github.errors }) });
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function setup(tokens: ProviderTokens = live()) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/health.ts": () => import("../convex/health"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
    "../convex/githubPrBatch.ts": () => import("../convex/githubPrBatch"),
    "../convex/githubPrBatchAction.ts": () => import("../convex/githubPrBatchAction"),
    "../convex/pullRequests.ts": () => import("../convex/pullRequests"),
    "../convex/githubDiscoveryAction.ts": () => import("../convex/githubDiscoveryAction"),
    "../convex/githubDiscovery.ts": () => import("../convex/githubDiscovery"),
  } });
  const h = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const readerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    await db.insert("memberships", { ...recordVersion, publicId: "reader", workspaceId, userId: readerId, role: "reader" });
    const id = await db.insert("integrationConnections", { ...recordVersion, publicId: "source", workspaceId, userId,
      provider: "github", accountId: proof.installationId, scopeIds: [repository, other], requestedScopes: ["pull_requests:read"],
      grantedScopes: ["pull_requests:read"], state: "active" });
    const secretRef = await db.insert("integrationSecrets", { connectionId: id, revision: 1,
      ...await sealProviderTokens((await db.get(id))!, 1, tokens) });
    await db.patch(id, { secretRef });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "test"));
    const archivedId = await db.insert("tasks", taskRecord(workspaceId, "old", { status: "archived" }));
    return { id, readerId, userId, workspaceId, taskId, archivedId, secretRef };
  });
  const owner = t.withIdentity({ subject: h.userId }), reader = t.withIdentity({ subject: h.readerId });
  const target = { workspaceId: h.workspaceId, publicId: "source" };
  const refresh = (as = owner) => as.mutation(anyApi.pullRequests.refreshNow, { workspaceId: h.workspaceId });
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const checkpoint = (repo = repository) => t.run(({ db }) => db.query("syncCheckpoints").withIndex("by_workspace_connection_stream",
    q => q.eq("workspaceId", h.workspaceId).eq("connectionId", h.id).eq("stream", "github:auto:" + repo)).unique());
  const seed = (urls: string[], taskId = h.taskId) => t.run(async ({ db }) => {
    const ids = [];
    for (const canonicalUrl of urls) ids.push(await db.insert("externalLinks", { ...recordVersion,
      workspaceId: h.workspaceId, taskId, publicId: crypto.randomUUID(), relationship: "reference", provider: "url",
      canonicalUrl, githubPrKey: URL.canParse(canonicalUrl) ? githubPrKey(new URL(canonicalUrl)) : undefined }));
    return ids;
  });
  const links = () => t.run(({ db }) => db.query("externalLinks").collect());
  const link = (key: string) => t.run(async ({ db }) => (await db.query("externalLinks").collect()).find(row => row.githubPrKey === key)!);
  const jobs = () => t.run(({ db }) => db.system.query("_scheduled_functions").collect());
  const connection = () => t.run(({ db }) => db.get(h.id));
  return { ...h, t, owner, reader, target, refresh, settle, checkpoint, seed, links, link, jobs, connection };
}
const pull = (repo: string, number: number) => "https://github.com/" + repo + "/pull/" + number;
function answer(repo: string, ...numbers: number[]) {
  for (const number of numbers) github.prs.set(repo + "#" + number, node(repo, number));
}

test("the hourly schedule is retired: it cannot be turned on, and a legacy wake stops it without reading", async () => {
  const h = await setup();
  const set = (intervalHours: number, expectedCadenceRevision: number, as = h.owner) => as.mutation(anyApi.connections.setGithubCadence,
    { ...h.target, repository, expectedRevision: 1, expectedCheckpointRevision: 0, operationId: crypto.randomUUID(),
      intervalHours, expectedCadenceRevision });
  await expect(set(1, 0)).rejects.toThrow(/GITHUB_SCHEDULE_RETIRED/);
  await expect(set(1, 0, h.reader)).rejects.toThrow();
  await h.seed([pull(repository, 1)]);
  // A schedule armed before the change: its wake ends it and reads nothing.
  const dueAt = Date.now() + 3_600_000;
  const legacy = await h.t.run(async ({ db, scheduler }) => {
    const checkpointId = await db.insert("syncCheckpoints", { ...recordVersion, revision: 0, workspaceId: h.workspaceId,
      connectionId: h.id, publicId: "legacy", stream: "github:auto:" + repository });
    const wakeJobId = await scheduler.runAt(dueAt, anyApi.connections.wakeGithubCadence, { checkpointId, cadenceRevision: 1, dueAt });
    await db.patch(checkpointId, { githubCadence: { ownerId: h.userId, revision: 1, connectionRevision: 1, intervalHours: 1,
      nextAt: dueAt, wakeJobId } });
    return checkpointId;
  });
  await h.settle();
  expect((await h.checkpoint())!.githubCadence).toMatchObject({ intervalHours: 0, revision: 2 });
  expect(provider.fetch).not.toHaveBeenCalled();
  expect((await h.jobs()).map(job => job.name)).toEqual(["connections:wakeGithubCadence"]);
  // Turning a legacy schedule off is still accepted.
  await h.t.run(({ db }) => db.patch(legacy, { githubCadence: { ownerId: h.userId, revision: 3, connectionRevision: 1, intervalHours: 1 } }));
  await set(0, 3);
  expect((await h.checkpoint())!.githubCadence).toMatchObject({ intervalHours: 0, revision: 4 });
});

test("opening Pull requests reads each selected repository with one request covering its tracked pull requests", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1), pull("team/test", 2), pull(repository, 3), pull(repository, 4), pull(other, 7), "https://example.org"]);
  await h.seed([pull(repository, 5)], h.archivedId);
  await h.t.run(async ({ db }) => {
    const merged = (await db.query("externalLinks").collect()).find(row => row.githubPrKey === "team/test#4")!;
    await db.patch(merged._id, { githubPullRequest: { connectionId: h.id, repository, number: 4, state: "merged", sourceUpdatedAt: 1 } });
  });
  answer(repository, 1, 2, 3);
  answer(other, 7);
  expect(await h.refresh()).toEqual({ queued: 2, repositories: 2, recent: 0, off: 0 });
  const batches = (await h.jobs()).filter(job => job.name === "githubPrBatchAction:run");
  expect(batches).toHaveLength(2);
  await h.settle();
  // One GraphQL request per repository; merged and archived pull requests are not read.
  expect(queries.sort((a, b) => a.repository.localeCompare(b.repository))).toEqual([
    { repository: other, numbers: [7] }, { repository, numbers: [1, 2, 3] }]);
  for (const key of ["team/test#1", "team/test#2", "team/test#3", "team/other#7"]) {
    expect((await h.link(key)).githubPullRequest).toMatchObject({ connectionId: h.id, state: "open" });
  }
  expect((await h.checkpoint())!.githubBatch).toMatchObject({ lastResult: "success", lastConfirmedRevision: 1 });
  expect((await h.checkpoint())!.githubBatch!.operationId).toBeUndefined();
  // At most once a minute per repository, and only for the owner.
  expect(await h.refresh()).toEqual({ queued: 0, repositories: 0, recent: 2, off: 0 });
  await expect(h.refresh(h.reader)).rejects.toThrow();
  await h.settle();
  expect(queries).toHaveLength(2);
});

test("an unchanged pull request is not written again; a changed one is, and a merge stops further reads", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1), pull(repository, 2)]);
  answer(repository, 1, 2);
  await h.refresh();
  await h.settle();
  const before = await h.links();
  vi.advanceTimersByTime(2 * minute);
  await h.refresh();
  await h.settle();
  // Team/Other tracks nothing, so only Team/Test is asked.
  expect(queries).toHaveLength(2);
  expect(await h.links()).toEqual(before);

  github.prs.set(repository + "#2", node(repository, 2, { state: "MERGED", updatedAt: "2026-11-30T11:00:00Z" }));
  vi.advanceTimersByTime(2 * minute);
  await h.refresh();
  await h.settle();
  const merged = await h.link("team/test#2");
  expect(merged.githubPullRequest).toMatchObject({ state: "merged" });
  expect(merged.revision).toBe(before.find(row => row._id === merged._id)!.revision + 1);
  expect(await h.link("team/test#1")).toEqual(before.find(row => row.githubPrKey === "team/test#1"));
  vi.advanceTimersByTime(2 * minute);
  await h.refresh();
  await h.settle();
  expect(queries.filter(query => query.repository === repository).at(-1)!.numbers).toEqual([1]);
});

test("a pull request GitHub cannot return is left as it was while the others apply; withheld comments still apply", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1), pull(repository, 2), pull(repository, 3)]);
  answer(repository, 1, 3);
  github.prs.set(repository + "#3", { ...node(repository, 3)!, comments: null });
  github.errors = [{ type: "NOT_FOUND", path: ["repository", "p2"] }, { type: "FORBIDDEN", path: ["repository", "p3", "comments"] }];
  await h.refresh();
  await h.settle();
  expect((await h.link("team/test#1")).githubPullRequest).toMatchObject({ state: "open" });
  expect((await h.link("team/test#2")).githubPullRequest).toBeUndefined();
  expect((await h.link("team/test#3")).githubPullRequest).toMatchObject({ state: "open" });
  expect((await h.checkpoint())!.githubBatch).toMatchObject({ lastResult: "success" });
});

test("an error outside the listed pull requests makes the whole read unusable", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1)]);
  answer(repository, 1);
  github.errors = [{ type: "SOMETHING", path: ["viewer"] }];
  await h.refresh();
  await h.settle();
  expect((await h.link("team/test#1")).githubPullRequest).toBeUndefined();
  expect((await h.checkpoint())!.githubBatch).toMatchObject({ lastResult: "unavailable" });
});

test("a rate limit cools the installation down and refreshes read nothing until it ends", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1), pull(other, 2)]);
  github.status = 429;
  github.headers = { "retry-after": "600" };
  await h.refresh();
  await h.settle();
  const until = (await h.connection())!.githubRateLimitedUntil!;
  expect(until).toBeGreaterThan(Date.now() + 9 * minute);
  expect((await h.checkpoint())!.githubBatch).toMatchObject({ lastResult: "rate_limited" });
  const asked = queries.length;
  vi.advanceTimersByTime(2 * minute);
  expect(await h.refresh()).toEqual({ queued: 0, repositories: 0, recent: 2, off: 0 });
  await h.settle();
  expect(queries).toHaveLength(asked);
  vi.setSystemTime(until + 1);
  github.status = 200;
  answer(repository, 1);
  answer(other, 2);
  expect(await h.refresh()).toMatchObject({ repositories: 2 });
  await h.settle();
  expect((await h.link("team/test#1")).githubPullRequest).toMatchObject({ state: "open" });
});

test("a rejected token asks the owner to reconnect", async () => {
  const h = await setup();
  await h.seed([pull(repository, 1)]);
  github.status = 401;
  await h.refresh();
  await h.settle();
  expect((await h.connection())!.state).toBe("reauthorization_required");
  expect((await h.link("team/test#1")).githubPullRequest).toBeUndefined();
});

test.each(["pause", "disconnect", "revision"] as const)("a %s before the read runs sends nothing", async change => {
  const h = await setup();
  await h.seed([pull(repository, 1)]);
  answer(repository, 1);
  await h.refresh();
  if (change === "revision") await h.t.run(({ db }) => db.patch(h.id, { revision: 2 }));
  else await h.owner.mutation(anyApi.connections[change], { ...h.target, operationId: crypto.randomUUID(), expectedRevision: 1 });
  await h.settle();
  expect(queries).toHaveLength(0);
  expect((await h.link("team/test#1")).githubPullRequest).toBeUndefined();
});

test("an expired installation token is renewed once before the batched read", async () => {
  const h = await setup({ ...live(), accessToken: "expired", expiresAt: Date.now() - 1 });
  provider.renew.mockImplementation(async () => ({ ...live(), accessToken: "successor" }));
  await h.seed([pull(repository, 1)]);
  answer(repository, 1);
  const fetch = provider.fetch.getMockImplementation()!;
  provider.fetch.mockImplementation(async (request: Request) => {
    expect(request.headers.get("authorization")).toBe("Bearer successor");
    return fetch(request);
  });
  await h.refresh();
  await h.settle();
  expect(provider.renew).toHaveBeenCalledOnce();
  const secret = (await h.t.run(({ db }) => db.get(h.secretRef)))!;
  expect(secret.revision).toBe(2);
  expect(secret.githubRenewal).toBeUndefined();
  expect((await h.link("team/test#1")).githubPullRequest).toMatchObject({ state: "open" });
});

test("a legacy grant containing duplicate spellings reads nothing", async () => {
  const h = await setup();
  await h.t.run(({ db }) => db.patch(h.id, { scopeIds: [repository, repository.toLowerCase()] }));
  await h.seed([pull(repository, 1)]);
  expect(await h.refresh()).toEqual({ queued: 0, repositories: 0, recent: 0, off: 0 });
  expect(await h.jobs()).toHaveLength(0);
});

test("GitHub import health reports the saved provider stream separately from the repository read", async () => {
  const h = await setup();
  await h.refresh();
  const legacy = await h.t.run(({ db }) => db.insert("syncCheckpoints", { ...recordVersion, workspaceId: h.workspaceId,
    connectionId: h.id, publicId: "old", stream: "legacy-stream" }));
  const record = await h.t.run(({ db }) => db.insert("syncCheckpoints", { ...recordVersion, workspaceId: h.workspaceId,
    connectionId: h.id, publicId: "saved-import", stream: "pull_requests:" + repository, lastSuccessAt: Date.now() }));
  const summary = await h.owner.query(anyApi.health.checkpoints, { workspaceId: h.workspaceId, connectionId: h.id });
  expect(summary.rows.map((row: { id: string }) => row.id)).toEqual([legacy, record]);
  const status = await h.owner.query(anyApi.connections.checkpoints, { ...h.target, paginationOpts: { numItems: 1, cursor: null } });
  expect(status.page.map((row: { publicId: string }) => row.publicId)).toEqual(["old"]);
  const next = await h.owner.query(anyApi.connections.checkpoints, { ...h.target, paginationOpts: { numItems: 1, cursor: status.continueCursor } });
  expect(next.page.map((row: { publicId: string }) => row.publicId)).toEqual(["saved-import"]);
});

test.each(["pause", "disconnect"] as const)("%s cancels a legacy repository wake", async operation => {
  const h = await setup();
  const dueAt = Date.now() + 3_600_000;
  await h.t.run(async ({ db, scheduler }) => {
    const checkpointId = await db.insert("syncCheckpoints", { ...recordVersion, workspaceId: h.workspaceId,
      connectionId: h.id, publicId: "legacy", stream: "github:auto:" + repository });
    const wakeJobId = await scheduler.runAt(dueAt, anyApi.connections.wakeGithubCadence, { checkpointId, cadenceRevision: 1, dueAt });
    await db.patch(checkpointId, { githubCadence: { ownerId: h.userId, revision: 1, connectionRevision: 1, intervalHours: 1,
      nextAt: dueAt, wakeJobId } });
  });
  await h.owner.mutation(anyApi.connections[operation], { ...h.target, operationId: crypto.randomUUID(), expectedRevision: 1 });
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(0);
  expect((await h.checkpoint())?.githubCadence?.intervalHours).toBe(0);
});
