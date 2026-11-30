import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { githubPrKey } from "../convex/model/githubPullRequest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

const hour = 3_600_000;
const repository = "Team/Test";
async function setup() {
  vi.useFakeTimers();
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/health.ts": () => import("../convex/health"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
  } });
  const h = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const readerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    await db.insert("memberships", { ...recordVersion, publicId: "reader", workspaceId, userId: readerId, role: "reader" });
    const id = await db.insert("integrationConnections", { ...recordVersion, publicId: "source", workspaceId, userId,
      provider: "github", accountId: "installation", scopeIds: [repository, "Team/Other"], requestedScopes: ["pull_requests:read"],
      grantedScopes: ["pull_requests:read"], state: "active" });
    const secretRef = await db.insert("integrationSecrets", { connectionId: id, iv: "inert", sealed: "inert", revision: 1 });
    await db.patch(id, { secretRef });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "test"));
    return { id, readerId, userId, workspaceId, taskId, secretRef };
  });
  const owner = t.withIdentity({ subject: h.userId }), reader = t.withIdentity({ subject: h.readerId });
  const target = { workspaceId: h.workspaceId, publicId: "source" };
  const args = (intervalHours: number, expectedCadenceRevision: number) => ({ ...target, repository,
    expectedRevision: 1, expectedCheckpointRevision: 0, operationId: crypto.randomUUID(), intervalHours, expectedCadenceRevision });
  const set = (hours: number, revision: number) => owner.mutation(anyApi.connections.setGithubCadence, args(hours, revision));
  const state = () => owner.query(anyApi.connections.githubRepositories, target);
  const checkpoint = () => t.run(({db}) => db.query("syncCheckpoints").withIndex("by_workspace_connection_stream",
    q => q.eq("workspaceId", h.workspaceId).eq("connectionId", h.id).eq("stream", "github:auto:" + repository)).unique());
  const wake = async () => {
    const row = (await checkpoint())!, cadence = row.githubCadence!;
    vi.setSystemTime(cadence.nextAt!);
    const wakeArgs = { checkpointId: row._id, cadenceRevision: cadence.revision, dueAt: cadence.nextAt };
    await t.mutation(anyApi.connections.wakeGithubCadence, wakeArgs);
    return wakeArgs;
  };
  const seed = (urls: string[]) => t.run(async ({db}) => {
    for (const [i, canonicalUrl] of urls.entries()) await db.insert("externalLinks", { ...recordVersion,
      workspaceId: h.workspaceId, taskId: h.taskId, publicId: "link-" + i, relationship: "reference", provider: "url",
      canonicalUrl, githubPrKey: githubPrKey(new URL(canonicalUrl)) });
  });
  const jobs = () => t.run(({db}) => db.system.query("_scheduled_functions").collect());
  const reads = async () => (await jobs()).filter(job => job.name === "githubRefreshAction:run");
  return { ...h, t, owner, reader, target, set, args, state, checkpoint, wake, seed, reads, jobs };
}

test("GitHub automatic refresh is an owner-only per-repository opt-in with revisioned replay and cancellation", async () => {
  const h = await setup();
  expect(await h.state()).toEqual([repository, "Team/Other"].map(repository => ({repository, checkpointRevision: 0, refreshState: "ready"})));
  expect(await h.jobs()).toHaveLength(0);
  await expect(h.reader.mutation(anyApi.connections.setGithubCadence, h.args(1, 0))).rejects.toThrow();
  await expect(h.owner.mutation(anyApi.connections.setGithubCadence, {...h.args(1, 0), repository: "Third/Repo"})).rejects.toThrow();
  const args = h.args(6, 0);
  const receipt = await h.owner.mutation(anyApi.connections.setGithubCadence, args);
  expect(await h.owner.mutation(anyApi.connections.setGithubCadence, args)).toEqual(receipt);
  await expect(h.set(1, 0)).rejects.toThrow(/REVISION_CONFLICT/);
  const before = (await h.state())[0];
  expect(before.cadence).toEqual({revision: 1, intervalHours: 6, nextAt: (await h.checkpoint())!.createdAt + 6 * hour});
  expect((await h.state())[1].cadence).toBeUndefined();
  await h.set(0, 1);
  expect((await h.state())[0].cadence).toEqual({revision: 2, intervalHours: 0});
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(0);
});

test("each interval scans one bounded advancing repository page regardless of unrelated history", async () => {
  const h = await setup();
  await h.seed([...Array.from({length: 64}, (_, i) => "https://github.com/team/other/pull/" + (i + 1)),
    ...Array.from({length: 12}, (_, i) => "https://github.com/TEAM/test/pull/" + (i + 1)), "https://example.org"]);
  await h.set(1, 0);
  expect(await h.reads()).toHaveLength(8);
  expect((await h.checkpoint())?.githubCadenceCursor).toBeTruthy();
  const stale = await h.wake();
  expect(await h.reads()).toHaveLength(12);
  expect((await h.checkpoint())?.githubCadenceCursor).toBeUndefined();
  await h.t.mutation(anyApi.connections.wakeGithubCadence, stale);
  expect(await h.reads()).toHaveLength(12);
  await h.wake();
  expect(await h.reads()).toHaveLength(20);
});

test("a page of removed and archived links advances past them without queuing reads", async () => {
  const h = await setup();
  const urls = Array.from({length: 9}, (_, i) => "https://github.com/team/test/pull/" + (i + 1));
  await h.seed(urls);
  await h.t.run(async ({db}) => {
    const archived = await db.insert("tasks", taskRecord(h.workspaceId, "old", {status: "archived"}));
    const links = await db.query("externalLinks").withIndex("by_workspace_github_pr_removed",
      q => q.eq("workspaceId", h.workspaceId)).collect();
    for (const link of links.slice(0, 4)) await db.patch(link._id, {removedAt: Date.now()});
    for (const link of links.slice(4, 8)) await db.patch(link._id, {taskId: archived});
  });
  await h.set(1, 0);
  expect(await h.reads()).toHaveLength(0);
  expect((await h.checkpoint())?.githubCadenceCursor).toBeTruthy();
  await h.wake();
  const jobs = await h.reads();
  expect(jobs).toHaveLength(1);
  const last = await h.t.run(({db}) => db.query("externalLinks").withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", h.workspaceId).eq("publicId", "link-8")).unique());
  expect(jobs[0].args[0]).toMatchObject({linkId: last!._id});
});

test("a legacy grant containing duplicate spellings cannot arm multiple schedules for the same repository", async () => {
  const h = await setup();
  await h.t.run(({db}) => db.patch(h.id, {scopeIds: [repository, repository.toLowerCase()]}));
  expect(await h.state()).toEqual([]);
  await expect(h.set(1, 0)).rejects.toThrow(/GITHUB_REFRESH_UNAVAILABLE/);
  expect(await h.jobs()).toHaveLength(0);
});

test("GitHub import health reports the saved provider stream separately from the automatic schedule", async () => {
  const h = await setup();
  await h.set(24, 0);
  const legacy = await h.t.run(({db}) => db.insert("syncCheckpoints", { ...recordVersion, workspaceId: h.workspaceId,
    connectionId: h.id, publicId: "old", stream: "legacy-stream" }));
  const record = await h.t.run(({db}) => db.insert("syncCheckpoints", { ...recordVersion, workspaceId: h.workspaceId,
    connectionId: h.id, publicId: "saved-import", stream: "pull_requests:" + repository, lastSuccessAt: Date.now() }));
  const summary = await h.owner.query(anyApi.health.checkpoints, { workspaceId: h.workspaceId, connectionId: h.id });
  expect(summary.rows.map((row: {id: string}) => row.id)).toEqual([legacy, record]);
  const status = await h.owner.query(anyApi.connections.checkpoints, {...h.target, paginationOpts: {numItems: 1, cursor: null}});
  expect(status.page.map((row: {publicId: string}) => row.publicId)).toEqual(["old"]);
  const next = await h.owner.query(anyApi.connections.checkpoints, {...h.target, paginationOpts: {numItems: 1, cursor: status.continueCursor}});
  expect(next.page.map((row: {publicId: string}) => row.publicId)).toEqual(["saved-import"]);
});

test("global pressure and credential rate limits retain the page and queue no provider reads until a due wake", async () => {
  const h = await setup();
  await h.seed(["https://github.com/team/test/pull/1"]);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.set(1, 0);
  const now = (await h.checkpoint())!.createdAt;
  expect((await h.state())[0].cadence).toMatchObject({intervalHours: 1, nextAt: now + 24 * hour, usageDeferred: true});
  expect(await h.reads()).toHaveLength(0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
  await h.set(6, 1);
  const retryAt = now + 26 * hour;
  await h.t.run(({db}) => db.patch(h.id, {githubRateLimitedUntil: retryAt}));
  await h.wake();
  expect((await h.state())[0]).toMatchObject({refreshState: "cooldown", retryAt, cadence: {nextAt: retryAt}});
  expect(await h.reads()).toHaveLength(0);
  await h.wake();
  expect(await h.reads()).toHaveLength(1);
});

test("re-enabling a restored GitHub schedule preserves its saved hold and scan position", async () => {
  const h = await setup();
  await h.seed(Array.from({ length: 9 }, (_, i) => "https://github.com/team/test/pull/" + (i + 1)));
  await h.set(1, 0);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  await h.wake();
  const held = (await h.checkpoint())!;
  const cadence = held.githubCadence!;
  expect(held.githubCadenceCursor).toBeTruthy();
  expect(cadence.usageDeferred).toBe(true);
  const before = await h.reads();
  let missingJob = cadence.wakeJobId!;
  await expect(h.t.run(async ({ scheduler }) => {
    missingJob = await scheduler.runAt(cadence.nextAt!, anyApi.connections.wakeGithubCadence, {
      checkpointId: held._id, cadenceRevision: cadence.revision, dueAt: cadence.nextAt,
    });
    throw new Error("Discard the fixture wake");
  })).rejects.toThrow("Discard the fixture wake");
  await h.t.run(async ({ db, scheduler }) => {
    await scheduler.cancel(cadence.wakeJobId!);
    await db.patch(held._id, { githubCadence: { ...cadence, wakeJobId: missingJob } });
  });
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "false");
  expect((await h.state())[0].cadence.intervalHours).toBe(0);
  await h.set(6, cadence.revision);
  const rearmed = (await h.checkpoint())!;
  expect(rearmed.githubCadence).toMatchObject({ intervalHours: 6, nextAt: cadence.nextAt, usageDeferred: true });
  expect(rearmed.githubCadenceCursor).toEqual(held.githubCadenceCursor);
  expect(await h.reads()).toEqual(before);
  await h.wake();
  expect(await h.reads()).toHaveLength(before.length + 1);
  expect((await h.checkpoint())!.githubCadenceCursor).toBeUndefined();
});

test.each(["pause", "disconnect"])("%s cancels all selected repo wakes and an old scheduled wake cannot restart them", async operation => {
  const h = await setup();
  await h.set(1, 0);
  await h.owner.mutation(anyApi.connections.setGithubCadence, {...h.args(6, 0), repository: "Team/Other"});
  const row = (await h.checkpoint())!;
  const args = { checkpointId: row._id, cadenceRevision: row.githubCadence!.revision, dueAt: row.githubCadence!.nextAt! };
  await h.owner.mutation(anyApi.connections[operation], {...h.target, operationId: crypto.randomUUID(), expectedRevision: 1});
  expect((await h.jobs()).filter(job => job.state.kind === "pending")).toHaveLength(0);
  vi.setSystemTime(args.dueAt);
  await h.t.mutation(anyApi.connections.wakeGithubCadence, args);
  expect(await h.reads()).toHaveLength(0);
  expect((await h.checkpoint())?.githubCadence?.intervalHours).toBe(0);
});

test.each(["owner", "secret", "scope", "revision"])("a due wake stops after losing its original %s", async change => {
  const h = await setup();
  await h.set(1, 0);
  await h.seed(["https://github.com/team/test/pull/1"]);
  await h.t.run(async ({db}) => {
    if (change === "owner") await db.patch(h.workspaceId, {ownerId: h.readerId});
    if (change === "secret") await db.delete(h.secretRef);
    if (change === "scope") await db.patch(h.id, {scopeIds: ["Team/Other"]});
    if (change === "revision") await db.patch(h.id, {revision: 2});
  });
  await h.wake();
  expect(await h.reads()).toHaveLength(0);
  expect((await h.checkpoint())?.githubCadence?.intervalHours).toBe(0);
});
