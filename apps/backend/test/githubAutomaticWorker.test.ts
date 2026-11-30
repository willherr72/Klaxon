import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { queueAutomaticGithubRefresh } from "../convex/githubRefresh";
import { ensurePersonalWorkspace } from "../convex/model/access";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

const repository = "Test-Org/Demo";
const url = "https://github.com/test-org/demo/pull/34";
const observation = { number: 34, url, updatedAt: "2026-01-08T17:30:00Z", state: "MERGED", reviewDecision: "APPROVED" };

async function fixture() {
  const t = convexTest({schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
  }});
  const h = await t.run(async ({db}) => {
    const owner = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, owner))._id;
    const connectionId = await db.insert("integrationConnections", {...recordVersion, workspaceId, userId: owner,
      publicId: "fixture-github", provider: "github", state: "active", accountId: "fixture", scopeIds: [repository],
      requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"]});
    const secretRef = await db.insert("integrationSecrets", {connectionId, revision: 1, sealed: "inert", iv: "inert"});
    await db.patch(connectionId, {secretRef});
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "fixture-task", {status: "waiting"}));
    const makeLink = (publicId: string) => db.insert("externalLinks", {...recordVersion, workspaceId, taskId, publicId,
      provider: "url", canonicalUrl: url, relationship: "reference", githubPrKey: "test-org/demo#34"});
    const linkId = await makeLink("fixture-link");
    const siblingId = await makeLink("sibling-link");
    const checkpointId = await db.insert("syncCheckpoints", {...recordVersion, workspaceId, connectionId, publicId: "checkpoint",
      stream: "github:auto:" + repository, githubCadence: {revision: 1, intervalHours: 6, ownerId: owner, connectionRevision: 1}});
    return {owner, workspaceId, taskId, connectionId, linkId, siblingId, checkpointId};
  });
  const queue = (revision = 1, repo = repository) => t.run(async ctx => queueAutomaticGithubRefresh(ctx,
    (await ctx.db.get(h.linkId))!, (await ctx.db.get(h.connectionId))!, repo, h.checkpointId, revision));
  const row = () => t.run(({db}) => db.get(h.linkId));
  const off = () => t.run(({db}) => db.patch(h.checkpointId, {
    githubCadence: {revision: 2, intervalHours: 0, connectionRevision: 1, ownerId: h.owner}}));
  const owner = t.withIdentity({subject: h.owner});
  const manual = (operationId: string) => owner.mutation(anyApi.githubRefresh.request, {
    workspaceId: h.workspaceId, taskId: h.taskId, linkPublicId: "fixture-link", expectedRevision: 1,
    connectionPublicId: "fixture-github", expectedConnectionRevision: 1, operationId});
  const list = () => owner.query(anyApi.links.list, {workspaceId: h.workspaceId, taskId: h.taskId,
    paginationOpts: {cursor: null, numItems: 10}});
  const job = async () => ({linkId: h.linkId, operationId: (await row())!.githubRefreshJob!.operationId!});
  return {...h, t, queue, row, off, manual, list, job};
}

test("a scheduled refresh reads the exact selected manual PR link and preserves its task and sibling", async () => {
  const h = await fixture();
  const before = () => h.t.run(async ({db}) => [await db.get(h.taskId), await db.get(h.siblingId)]);
  const originals = await before();
  expect(await h.queue(2)).toBe(false);
  expect(await h.queue(1, "Other/Demo")).toBe(false);
  expect(await h.queue()).toBe(true);
  expect(await h.queue()).toBe(false);
  const job = await h.job();
  const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
  expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, {...job, grant})).toBe(true);
  await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome: {kind: "success", observation}});
  expect(await before()).toEqual(originals);
  expect(await h.row()).toMatchObject({revision: 2, githubPullRequest: {state: "merged"},
    githubRefreshJob: {lastResult: "confirmed"}});
  expect(await h.queue()).toBe(false);
});

test("turning the cadence off before a worker starts lets an explicit manual request replace the queued work", async () => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const stale = await h.job();
  await h.off();
  const list = await h.list();
  expect(list.page.find((l: {publicId: string}) => l.publicId === "fixture-link").githubRefresh.state).toBe("ready");
  const manualId = crypto.randomUUID();
  expect(await h.manual(manualId)).toEqual({status: "queued"});
  expect(await h.manual(manualId)).toEqual({status: "queued"});
  expect(await h.t.mutation(anyApi.githubRefresh.start, stale)).toBeNull();
  expect(await h.t.mutation(anyApi.githubRefresh.start, {linkId: h.linkId, operationId: manualId})).toMatchObject({repository});
});

test("automatic reads stay exhausted for the failed link until the owner explicitly retries", async () => {
  const h = await fixture();
  for (let failures = 1; failures <= 5; failures++) {
    expect(await h.queue()).toBe(true);
    const job = await h.job();
    const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
    await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome: {kind: "transient"}});
    const failed = (await h.row())!.githubRefreshJob!;
    expect(failed.failures).toBe(failures);
    vi.setSystemTime(failed.retryAt! + 1);
  }
  expect(await h.queue()).toBe(false);
  const paused = (await h.list()).page.find((link: {publicId: string}) => link.publicId === "fixture-link");
  expect(paused.githubRefresh).toMatchObject({state: "ready", automaticRetriesStopped: true});
  const siblingQueued = await h.t.run(async ctx => queueAutomaticGithubRefresh(ctx,
    (await ctx.db.get(h.siblingId))!, (await ctx.db.get(h.connectionId))!, repository, h.checkpointId, 1));
  expect(siblingQueued).toBe(true);
  expect(await h.manual(crypto.randomUUID())).toEqual({status: "queued"});
  expect((await h.row())!.githubRefreshJob!.failures).toBe(0);
});

test("an explicit request coalesced with an active automatic job survives a subsequent cadence stop", async () => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const job = await h.job();
  const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
  expect(await h.manual(crypto.randomUUID())).toEqual({status: "coalesced"});
  await h.off();
  expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, {...job, grant})).toBe(true);
  await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome: {kind: "success", observation}});
  expect((await h.row())!.githubPullRequest?.state).toBe("merged");
});

test.each(["off", "deployment pressure", "connection pause"] as const)(
  "%s fences a started automatic read before transport and publication", async reason => {
    const h = await fixture();
    expect(await h.queue()).toBe(true);
    const job = await h.job();
    const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
    if (reason === "off") await h.off();
    if (reason === "deployment pressure") vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
    if (reason === "connection pause") await h.t.run(({db}) => db.patch(h.connectionId, {state: "paused", revision: 2}));
    expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, {...job, grant})).toBe(false);
    await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome: {kind: "success", observation}});
    expect((await h.row())!.githubPullRequest).toBeUndefined();
    expect(await h.queue()).toBe(false);
    if (reason === "deployment pressure") {
      vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "");
      expect(await h.manual(crypto.randomUUID())).toEqual({status: "queued"});
    }
  });

test("usage pressure at action start releases the consumed automatic job and permits an owner-requested read", async () => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const stale = await h.job();
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  expect(await h.t.mutation(anyApi.githubRefresh.start, stale)).toBeNull();
  const operationId = crypto.randomUUID();
  expect(await h.manual(operationId)).toEqual({status: "queued"});
  expect(await h.t.mutation(anyApi.githubRefresh.start, {linkId: h.linkId, operationId})).toMatchObject({repository});
});

test.each(["success", "rate_limited"] as const)("a response arriving after cadence withdrawal handles %s", async kind => {
  const h = await fixture();
  expect(await h.queue()).toBe(true);
  const job = await h.job();
  const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
  expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, {...job, grant})).toBe(true);
  await h.off();
  const outcome = kind === "success" ? {kind, observation} : {kind, retryAfterMs: 300_000};
  await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome});
  expect((await h.row())!.githubPullRequest).toBeUndefined();
  const connection = await h.t.run(({db}) => db.get(h.connectionId));
  if (kind === "rate_limited") expect(connection?.githubRateLimitedUntil).toBeGreaterThanOrEqual(Date.now() + 300_000);
  else expect(connection?.githubRateLimitedUntil).toBeUndefined();
});

test("a prepared candidate from an older connection revision cannot queue work on a renewed grant", async () => {
  const h = await fixture();
  expect(await h.t.run(async ctx => {
    const previous = (await ctx.db.get(h.connectionId))!;
    await ctx.db.patch(h.connectionId, {revision: previous.revision + 1});
    return queueAutomaticGithubRefresh(ctx, (await ctx.db.get(h.linkId))!, previous, repository, h.checkpointId, 1);
  })).toBe(false);
  expect((await h.row())!.githubRefreshJob).toBeUndefined();
});
