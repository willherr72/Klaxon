import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { sealProviderTokens } from "../convex/model/providerTokens";
import { recordVersion, taskRecord } from "./fixtures";

const provider = vi.hoisted(() => ({renew: vi.fn(), read: vi.fn()}));
vi.mock("../convex/model/githubOAuth", () => ({
  githubOAuthConfig: () => ({}), renewGithubInstallation: provider.renew,
  githubRenewalFailure: () => ({kind: "transient"}),
}));
vi.mock("../convex/model/githubPrHttp", () => ({makeGithubPrReader: () => provider.read}));
vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: {auth: {getUserIdentity(): Promise<{subject: string} | null>}}) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const repository = "Fixture/Planner";
const proof = {appId: "73", clientId: "client", installationId: "83", userId: 901,
  login: "owner", repositories: [{name: "fixture/planner", id: 934}]};
const successor = () => ({accessToken: "successor", expiresAt: Date.now() + 3600_000, githubInstallation: proof});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  provider.renew.mockReset().mockImplementation(async () => successor());
  provider.read.mockReset().mockImplementation(async ({number}, token) => {
    expect(token).toBe("successor");
    return {kind: "success", observation: {number, url: "https://github.com/Fixture/Planner/pull/" + number,
      updatedAt: "2026-01-01T00:00:00Z", state: "MERGED", reviewDecision: "APPROVED"}};
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function parkedSibling() {
  const t = convexTest({schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
  }});
  const ids = await t.run(async ({db}) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const connectionId = await db.insert("integrationConnections", {workspaceId, userId, ...recordVersion,
      publicId: "source", accountId: "83", provider: "github", state: "active", scopeIds: [repository],
      requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"]});
    const binding = (await db.get(connectionId))!;
    const secretId = await db.insert("integrationSecrets", {connectionId, revision: 1,
      ...await sealProviderTokens(binding, 1, {accessToken: "expired", expiresAt: Date.now() - 1, githubInstallation: proof})});
    await db.patch(connectionId, {secretRef: secretId});
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "task"));
    const insertLink = (number: number) => db.insert("externalLinks", {workspaceId, taskId, ...recordVersion,
      publicId: "pr-" + number, provider: "url", relationship: "reference", githubPrKey: "fixture/planner#" + number,
      canonicalUrl: "https://github.com/Fixture/Planner/pull/" + number});
    return {binding, workspaceId, userId, taskId, secretId, firstLink: await insertLink(34), sibling: await insertLink(35)};
  });
  const owner = t.withIdentity({subject: ids.userId});
  const refresh = (number: number, operationId: string) => owner.mutation(anyApi.githubRefresh.request, {
    workspaceId: ids.workspaceId, taskId: ids.taskId, linkPublicId: "pr-" + number, expectedRevision: 1,
    connectionPublicId: "source", expectedConnectionRevision: 1, operationId,
  });
  const first = {linkId: ids.firstLink, operationId: crypto.randomUUID()};
  const sibling = {linkId: ids.sibling, operationId: crypto.randomUUID()};
  await refresh(34, first.operationId);
  // Stop the first consumer at the exact persisted claim; its eventual action delivery
  // sees the existing started bit. The competing request goes through actual scheduler delivery.
  const {grant} = await t.mutation(anyApi.githubRefresh.start, first);
  const claimId = await t.mutation(anyApi.githubRefresh.claimRenewal, {...first, grant});
  expect(typeof claimId).toBe("string");
  await refresh(35, sibling.operationId);
  const drain = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await t.finishInProgressScheduledFunctions();
  };
  const link = () => t.run(({db}) => db.get(ids.sibling));
  const secret = () => t.run(({db}) => db.get(ids.secretId));
  const scheduled = () => t.run(({db}) => db.system.query("_scheduled_functions").collect());
  await drain(5);
  const waiting = (await scheduled()).filter(row => row.state.kind === "pending");
  const wakeAt = (await secret())!.githubRenewal!.expiresAt;
  expect(waiting.map(row => [row.scheduledTime, row.args])).toEqual([[wakeAt, [sibling]]]);
  const original = (await link())!.githubRefreshJob!;
  expect(original.operationId).toBe(sibling.operationId);
  expect(original.started).toBeUndefined();
  expect(original.retryAt).toBeGreaterThan(wakeAt);
  expect(provider.renew).not.toHaveBeenCalled();
  expect(provider.read).not.toHaveBeenCalled();
  return {t, ids, first, grant, claimId, wakeAt, expiresAt: original.retryAt!, refresh, drain, link, secret, scheduled};
}

test.each(["committed", "abandoned"])("the scheduled sibling resumes at lease expiry when the claim was %s", async state => {
  const h = await parkedSibling();
  if (state === "committed") {
    const envelope = await sealProviderTokens(h.ids.binding, 2, successor());
    expect(await h.t.mutation(anyApi.githubRefresh.commitRenewal, {
      ...h.first, grant: h.grant, claimId: h.claimId, ...envelope,
    })).toBe(true);
  }
  await h.drain(h.wakeAt - Date.now() - 1);
  expect(provider.read).not.toHaveBeenCalled();
  await h.drain(1);
  expect(provider.renew).toHaveBeenCalledTimes(state === "committed" ? 0 : 1);
  expect(provider.read).toHaveBeenCalledTimes(1);
  expect((await h.link())!.githubRefreshJob).toMatchObject({lastResult: "confirmed"});
  expect((await h.secret())!.revision).toBe(2);
  expect((await h.scheduled()).every(row => row.state.kind === "success")).toBe(true);
});

test("a sibling dispatched at the original operation deadline makes no read and a fresh owner request recovers", async () => {
  const h = await parkedSibling();
  // Simulate the scheduler being unavailable until the original deadline. Changing system time
  // leaves pending timer delays intact, so dispatch the already-scheduled wake at that instant.
  const pendingDelay = h.wakeAt - Date.now();
  vi.setSystemTime(h.expiresAt - pendingDelay);
  await h.drain(pendingDelay);
  expect(Date.now()).toBe(h.expiresAt);
  expect(provider.renew).not.toHaveBeenCalled();
  expect(provider.read).not.toHaveBeenCalled();
  expect((await h.link())!.githubPullRequest).toBeUndefined();
  expect((await h.secret())!.revision).toBe(1);
  expect((await h.scheduled()).every(row => row.state.kind === "success")).toBe(true);
  expect(await h.refresh(35, crypto.randomUUID())).toEqual({status: "queued"});
  await h.drain(5);
  expect(provider.renew).toHaveBeenCalledTimes(1);
  expect(provider.read).toHaveBeenCalledTimes(1);
  expect((await h.link())!.githubRefreshJob).toMatchObject({lastResult: "confirmed"});
});
