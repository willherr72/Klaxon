import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { queueAutomaticGithubRefresh } from "../convex/githubRefresh";
import * as cadence from "../convex/model/githubRefresh";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "../convex/model/providerTokens";
import { recordVersion, taskRecord } from "./fixtures";

const provider = vi.hoisted(() => ({ renew: vi.fn(), read: vi.fn() }));
vi.mock("../convex/model/githubOAuth", () => ({
  githubOAuthConfig: () => ({}), renewGithubInstallation: provider.renew,
  githubRenewalFailure: (error: { kind?: string }) => ({ kind: error.kind ?? "transient" }),
}));
vi.mock("../convex/model/githubPrHttp", () => ({ makeGithubPrReader: () => provider.read }));
const repository = "Fixture/Planner";
const proof = { appId: "73", clientId: "client", installationId: "83", userId: 901,
  login: "owner", repositories: [{ name: repository.toLowerCase(), id: 934 }] };
const old = () => ({ accessToken: "expired", expiresAt: Date.now() - 1, githubInstallation: proof });
const next = () => ({ ...old(), accessToken: "successor", expiresAt: Date.now() + 3600_000 });
const api = anyApi.githubRefresh;
const run = anyApi.githubRefreshAction.run;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  provider.renew.mockReset().mockImplementation(async () => next());
  provider.read.mockReset().mockImplementation(async ({ number }, token) => {
    expect(token).toBe("successor");
    return { kind: "success", observation: { number, url: "https://github.com/Fixture/Planner/pull/" + number,
      updatedAt: "2026-01-01T00:00:00Z", state: "MERGED", reviewDecision: "APPROVED" } };
  });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function fixture(tokens: ProviderTokens = old()) {
  const t = convexTest({schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
  }});
  const h = await t.run(async ctx => {
    const {db} = ctx;
    const ownerId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, ownerId))._id;
    const connectionId = await db.insert("integrationConnections", {workspaceId, ...recordVersion, userId: ownerId,
      provider: "github", state: "active", scopeIds: [repository], accountId: proof.installationId, publicId: "github",
      requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"]});
    const binding = (await db.get(connectionId))!;
    const secretId = await db.insert("integrationSecrets", {connectionId, revision: 1,
      ...await sealProviderTokens(binding, 1, tokens)});
    await db.patch(connectionId, {secretRef: secretId});
    const connection = (await db.get(connectionId))!;
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "unchanged", {status: "waiting"}));
    const checkpointId = await db.insert("syncCheckpoints", {workspaceId, ...recordVersion, connectionId, publicId: "checkpoint",
      stream: "github:auto:" + repository, githubCadence: {ownerId, revision: 1, connectionRevision: 1, intervalHours: 6}});
    const jobs = [];
    for (const number of [34, 35]) {
      const linkId = await db.insert("externalLinks", {workspaceId, ...recordVersion, taskId, publicId: "pr-" + number,
        provider: "url", relationship: "reference", canonicalUrl: "https://github.com/Fixture/Planner/pull/" + number,
        githubPrKey: "fixture/planner#" + number});
      expect(await queueAutomaticGithubRefresh(ctx, (await db.get(linkId))!, connection, repository, checkpointId, 1)).toBe(true);
      jobs.push({ linkId, operationId: (await db.get(linkId))!.githubRefreshJob!.operationId! });
    }
    return { connectionId, secretId, checkpointId, jobs, binding, taskId };
  });
  const secret = () => t.run(({db}) => db.get(h.secretId));
  const connection = () => t.run(({db}) => db.get(h.connectionId));
  const link = (index = 0) => t.run(({db}) => db.get(h.jobs[index].linkId));
  return {...h, t, secret, connection, link};
}

test("an expired installation token rotates inside the current grant and a queued sibling reads its successor", async () => {
  const h = await fixture();
  const before = await h.connection();
  const original = await h.t.run(({db}) => db.get(h.taskId));
  await h.t.action(run, h.jobs[0]);
  await h.t.action(run, h.jobs[1]);
  expect(provider.renew).toHaveBeenCalledTimes(1);
  expect(provider.read).toHaveBeenCalledTimes(2);
  const secret = (await h.secret())!;
  expect(secret.revision).toBe(2);
  expect(await openProviderTokens(h.binding, 2, secret)).toMatchObject({accessToken: "successor", githubInstallation: proof});
  expect(await h.connection()).toEqual(before);
  expect(await h.t.run(({db}) => db.get(h.taskId))).toEqual(original);
  expect((await h.link())!.githubRefreshJob?.lastResult).toBe("confirmed");
  expect((await h.link(1))!.githubRefreshJob?.lastResult).toBe("confirmed");
});

test("a competing expired link parks for one wake and cannot claim or overwrite the replacement", async () => {
  const h = await fixture();
  const first = await h.t.mutation(api.start, h.jobs[0]);
  const second = await h.t.mutation(api.start, h.jobs[1]);
  const { grant } = first;
  const claimId = await h.t.mutation(api.claimRenewal, {...h.jobs[0], grant});
  expect(typeof claimId).toBe("string");
  expect(await h.t.mutation(api.claimRenewal, {...h.jobs[1], grant: second.grant})).toBeNull();
  expect((await h.link(1))!.githubRefreshJob?.started).toBeUndefined();
  const scheduled = await h.t.run(({db}) => db.system.query("_scheduled_functions").collect());
  expect(scheduled.filter(row => row.scheduledTime > Date.now()).map(row => row.args)).toEqual([[h.jobs[1]]]);
  const envelope = await sealProviderTokens(h.binding, 2, next());
  expect(await h.t.mutation(api.commitRenewal, {...h.jobs[0], grant, claimId, ...envelope})).toBe(true);
  expect(await h.t.mutation(api.commitRenewal, {...h.jobs[0], grant, claimId, ...envelope})).toBe(true);
  expect((await h.link())!.githubRefreshJob?.started).toBe(true);
  expect((await h.link(1))!.githubRefreshJob?.operationId).toBe(h.jobs[1].operationId);
  await h.t.action(run, h.jobs[1]);
  expect(provider.renew).not.toHaveBeenCalled();
  expect(provider.read).toHaveBeenCalledOnce();
});

test("credential cooldown between provider read and commit preserves the old PR metadata", async () => {
  const h = await fixture(next());
  const job = h.jobs[0];
  const { grant } = await h.t.mutation(api.start, job);
  const retryAt = Date.now() + 300_000;
  await h.t.run(({db}) => db.patch(h.connectionId, {githubRateLimitedUntil: retryAt}));
  await h.t.mutation(api.finish, {...job, grant, outcome: {kind: "success", observation: {
    number: 34, url: "https://github.com/Fixture/Planner/pull/34", updatedAt: "2026-01-01T00:00:00Z",
    state: "MERGED", reviewDecision: "APPROVED",
  }}});
  expect((await h.link())!.githubPullRequest).toBeUndefined();
  expect((await h.link())!.githubRefreshJob).toMatchObject({retryAt});
});

test.each(["unauthorized", "rate_limited"] as const)(
  "a delayed %s response for the old secret requeues the sibling against the verified successor", async kind => {
    const h = await fixture();
    const [first, sibling] = h.jobs;
    const {grant} = await h.t.mutation(api.start, first);
    const earlier = await h.t.mutation(api.start, sibling);
    const claimId = await h.t.mutation(api.claimRenewal, {...first, grant});
    const envelope = await sealProviderTokens(h.binding, 2, next());
    expect(await h.t.mutation(api.commitRenewal, {...first, grant, claimId, ...envelope})).toBe(true);
    await h.t.mutation(api.finish, {...sibling, grant: earlier.grant, outcome: {kind}});
    expect((await h.connection())!.state).toBe("active");
    expect((await h.connection())!.githubRateLimitedUntil).toBeUndefined();
    expect((await h.link(1))!.githubRefreshJob).toMatchObject({operationId: sibling.operationId});
    expect((await h.link(1))!.githubRefreshJob?.started).toBeUndefined();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await h.link(1))!.githubRefreshJob?.lastResult).toBe("confirmed");
    expect(provider.renew).not.toHaveBeenCalled();
  });

test.each(["pause", "cadence", "replacement", "lost-lease", "pressure"] as const)(
  "a renewal response after %s cannot publish a successor or read PR metadata", async change => {
    const h = await fixture();
    provider.renew.mockImplementationOnce(async () => {
      if (change === "pause") await h.t.run(({db}) => db.patch(h.connectionId, {state: "paused", revision: 2}));
      if (change === "cadence") await h.t.run(({db}) => db.patch(h.checkpointId, {githubCadence: undefined}));
      if (change === "replacement") await h.t.run(async ({db}) => {
        await db.patch(h.secretId, {revision: 4, iv: "replacement", sealed: "replacement"});
        await db.patch(h.connectionId, {revision: 2});
      });
      if (change === "lost-lease") vi.setSystemTime(Date.now() + 36_000);
      if (change === "pressure") vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
      return next();
    });
    await h.t.action(run, h.jobs[0]);
    expect(provider.renew).toHaveBeenCalledOnce();
    expect(provider.read).not.toHaveBeenCalled();
    expect((await h.secret())!.revision).toBe(change === "replacement" ? 4 : 1);
    expect((await h.link())!.githubPullRequest).toBeUndefined();
  });

test("a legacy expired installation without renewable proof requires fresh sign-in", async () => {
  const h = await fixture({accessToken: "old", expiresAt: Date.now() - 1});
  await h.t.action(run, h.jobs[0]);
  expect(provider.renew).not.toHaveBeenCalled();
  expect(provider.read).not.toHaveBeenCalled();
  expect((await h.connection())!.state).toBe("reauthorization_required");
});

test("expiry during the PR preflight renews before the first outbound read", async () => {
  const expiresAt = Date.now() + 100;
  const h = await fixture({...old(), expiresAt});
  const original = cadence.cadenceAllowsRead;
  const gate = vi.spyOn(cadence, "cadenceAllowsRead").mockImplementationOnce(original)
    .mockImplementationOnce((...args) => {
      vi.setSystemTime(expiresAt);
      return original(...args);
    });
  try {
    await h.t.action(run, h.jobs[0]);
  } finally {
    gate.mockRestore();
  }
  expect(provider.read.mock.calls.map(call => call[1])).toEqual(["successor"]);
  expect(provider.renew).toHaveBeenCalledTimes(1);
  expect((await h.connection())!.state).toBe("active");
  expect((await h.link())!.githubRefreshJob?.lastResult).toBe("confirmed");
});

test.each(["at expiry", "just before expiry", "legacy", "cadence withdrawn"] as const)(
  "a PR authorization response is evaluated against its token and current grant: %s", async scenario => {
    const expiresAt = Date.now() + 100;
    const h = await fixture({accessToken: "original", expiresAt, githubInstallation: scenario === "legacy" ? undefined : proof});
    provider.read.mockImplementationOnce(async () => {
      if (scenario === "cadence withdrawn") await h.t.run(({db}) => db.patch(h.checkpointId, {githubCadence: undefined}));
      vi.setSystemTime(scenario === "just before expiry" ? expiresAt - 1 : expiresAt);
      return {kind: "unauthorized"};
    });
    await h.t.action(run, h.jobs[0]);
    const renewed = scenario === "at expiry";
    expect(provider.renew).toHaveBeenCalledTimes(renewed ? 1 : 0);
    expect(provider.read.mock.calls.map(call => call[1])).toEqual(renewed ? ["original", "successor"] : ["original"]);
    expect((await h.secret())!.revision).toBe(renewed ? 2 : 1);
    expect((await h.connection())!.state).toBe(renewed || scenario === "cadence withdrawn" ? "active" : "reauthorization_required");
    if (renewed) expect((await h.link())!.githubRefreshJob?.lastResult).toBe("confirmed");
  });

test("a second local expiry ends the job with bounded backoff and leaves the installation active", async () => {
  const h = await fixture();
  const expiresAt = Date.now() + 100;
  provider.renew.mockResolvedValueOnce({...next(), expiresAt});
  provider.read.mockImplementationOnce(async () => {
    vi.setSystemTime(expiresAt);
    return {kind: "unauthorized"};
  });
  await h.t.action(run, h.jobs[0]);
  expect(provider.renew).toHaveBeenCalledTimes(1);
  expect(provider.read).toHaveBeenCalledTimes(1);
  expect((await h.secret())!.revision).toBe(2);
  expect((await h.connection())!.state).toBe("active");
  expect((await h.link())!.githubRefreshJob).toMatchObject({lastResult: "transient", failures: 1, retryAt: expiresAt + 30_000});
});

test("withdrawal between provider requests prevents the next network hop without invalidating the installation", async () => {
  const h = await fixture();
  const outbound = vi.fn(async () => new Response(null, {status: 204}));
  vi.stubGlobal("fetch", outbound);
  provider.renew.mockImplementationOnce(async (send: typeof fetch) => {
    await send("https://fixture.invalid/installation");
    await h.t.run(({db}) => db.patch(h.checkpointId, {githubCadence: undefined}));
    await send("https://fixture.invalid/repositories");
    return next();
  });
  await h.t.action(run, h.jobs[0]);
  expect(outbound.mock.calls).toEqual([["https://fixture.invalid/installation", undefined]]);
  expect(provider.read).not.toHaveBeenCalled();
  expect((await h.secret())!.revision).toBe(1);
  expect((await h.connection())!.state).toBe("active");
});

test("a successor with different administrator proof cannot replace the original grant", async () => {
  const h = await fixture();
  const args = h.jobs[0];
  const {grant} = await h.t.mutation(api.start, args);
  const claimId = await h.t.mutation(api.claimRenewal, {...args, grant});
  const envelope = await sealProviderTokens(h.binding, 2, {...next(), githubInstallation: {...proof, userId: 902}});
  await expect(h.t.mutation(api.commitRenewal, {...args, grant, claimId, ...envelope})).rejects.toThrow("INVALID_GITHUB_RENEWAL");
  expect((await h.secret())!.revision).toBe(1);
});

test.each(["rate_limited", "transient", "unauthorized"])("a %s renewal is recorded without publishing a successor", async kind => {
  const h = await fixture();
  provider.renew.mockRejectedValueOnce({kind});
  await h.t.action(run, h.jobs[0]);
  expect((await h.secret())!.revision).toBe(1);
  expect(provider.read).not.toHaveBeenCalled();
  expect((await h.link())!.githubRefreshJob?.lastResult).toBe(kind === "unauthorized" ? "unavailable" : kind);
  expect((await h.connection())!.state).toBe(kind === "unauthorized" ? "reauthorization_required" : "active");
  if (kind === "rate_limited") expect((await h.connection())!.githubRateLimitedUntil).toBeGreaterThan(Date.now());
});
