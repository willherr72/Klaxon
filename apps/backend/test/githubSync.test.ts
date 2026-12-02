import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { sealProviderTokens } from "../convex/model/providerTokens";
import type { GithubPrObservation, ReadGithubPr } from "../convex/model/githubRefreshReader";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { readBackup } from "../convex/model/backupStore";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const reader = vi.hoisted(() => vi.fn<ReadGithubPr>());
vi.mock("../convex/model/githubPrHttp", () => ({makeGithubPrReader: () => reader}));
const baseUrl = "https://github.com/test-org/demo/pull/34";
const merged = { number: 34, sourceUpdatedAt: 250, state: "merged", review: "approved", checks: "passed" };

async function setup(checks = true) {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/githubRefresh.ts": () => import("../convex/githubRefresh"),
    "../convex/githubRefreshAction.ts": () => import("../convex/githubRefreshAction"),
    "../convex/githubSync.ts": () => import("../convex/githubSync"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/connections.ts": () => import("../convex/connections"),
  } });
  const h = await t.run(async ({ db }) => {
    const owner = await db.insert("users", {});
    const reader = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, owner))._id;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: reader, role: "reader", publicId: "reader" });
    const scopes = checks ? ["pull_requests:read", "checks:read"] : ["pull_requests:read"];
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId: owner, publicId: "git",
      provider: "github", state: "active", accountId: "fixture", scopeIds: ["Test-Org/Demo"], requestedScopes: scopes, grantedScopes: scopes });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "fixture", iv: "fixture" });
    await db.patch(connectionId, { secretRef });
    const a = await db.insert("tasks", taskRecord(workspaceId, "task-a"));
    const b = await db.insert("tasks", taskRecord(workspaceId, "task-b", {status: "waiting"}));
    return { owner, reader, workspaceId, connectionId, a, b };
  });
  const scope = { workspaceId: h.workspaceId, connectionId: h.connectionId, expectedConnectionRevision: 1, repository: "Test-Org/Demo" };
  const apply = (expectedCheckpointRevision: number, records: Record<string, unknown>[], extra = {}) =>
    t.mutation(anyApi.githubSync.applyPage, { ...scope, accountId: "fixture", expectedCheckpointRevision,
      cursor: String(expectedCheckpointRevision + 1), records, ...extra });
  const observe = (expectedCheckpointRevision: number, observation: Record<string, unknown>, extra = {}) =>
    t.mutation(anyApi.githubSync.applyPrView, { ...scope, accountId: "fixture", expectedCheckpointRevision,
      requestCursor: expectedCheckpointRevision ? String(expectedCheckpointRevision) : null,
      cursor: String(expectedCheckpointRevision + 1), observation, ...extra });
  const user = t.withIdentity({ subject: h.owner });
  const link = (taskId: typeof h.a, command: Record<string, unknown>) => user.mutation(anyApi.links.apply,
    { workspaceId: h.workspaceId, taskId, operationId: crypto.randomUUID(), command });
  const list = async (taskId: typeof h.a, subject = h.owner) => (await t.withIdentity({subject}).query(anyApi.links.list,
    { workspaceId: h.workspaceId, taskId, paginationOpts: {numItems: 10, cursor: null} })).page;
  return { ...h, t, scope, apply, observe, link, list };
}

const prView = { url: baseUrl, number: 34, state: "OPEN", updatedAt: "2026-11-27T10:00:00Z" };

test("an offline PR observation enriches the scoped manual link and preserves its task", async () => {
  const h = await setup(false);
  await h.link(h.b, {kind:"link.add", publicId:"manual", url:baseUrl});
  const task = await h.t.run(({db}) => db.get(h.b));
  expect(await h.observe(0, prView)).toEqual({revision:1, updatedLinks:1});
  expect((await h.list(h.b))[0].pullRequest).toEqual({state:"open", followUp:null, sourceUpdatedAt:Date.parse(prView.updatedAt), lane:"progress"});
  const observation = {...prView, state:"CLOSED", reviewDecision:"CHANGES_REQUESTED", updatedAt:"2026-11-27T10:01:00Z"};
  expect(await h.observe(1, observation)).toEqual({revision:2, updatedLinks:1});
  expect((await h.list(h.b))[0].pullRequest).toMatchObject({state:"closed", review:"changes_requested", followUp:"closed"});
  await expect(h.observe(2, {...observation, reviewDecision:"APPROVED"})).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
  expect(await h.observe(2, observation)).toEqual({revision:3, updatedLinks:0});
  expect(await h.observe(3, prView)).toEqual({revision:4, updatedLinks:0});
  await h.observe(4, {...observation, state:"MERGED", reviewDecision:"APPROVED", updatedAt:"2026-11-27T10:02:00.123Z"});
  expect((await h.list(h.b))[0].pullRequest).toMatchObject({state:"merged", review:"approved", followUp:"merged"});
  expect(await h.t.run(({db}) => db.get(h.b))).toEqual(task);
});

test("partial PR observations preserve previously known domains and the checkpoint", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"manual", url:baseUrl});
  await h.observe(0, {...prView, reviewDecision:"REVIEW_REQUIRED"});
  const later = {...prView, updatedAt:"2026-11-27T11:00:00Z"};
  await expect(h.observe(1, later)).rejects.toThrow(/INCOMPLETE_GITHUB_OBSERVATION/);
  expect((await h.list(h.a))[0].pullRequest).toMatchObject({review:"required", sourceUpdatedAt:Date.parse(prView.updatedAt)});
  await h.observe(1, {...later, reviewDecision:""});
  expect((await h.list(h.a))[0].pullRequest).not.toHaveProperty("review");
  await h.apply(2, [{...merged, sourceUpdatedAt:Date.parse("2026-11-27T11:01:00Z")}]);
  const before = await h.list(h.a);
  await expect(h.observe(3, {...later, reviewDecision:"APPROVED", updatedAt:"2026-11-27T11:02:00Z"}))
    .rejects.toThrow(/INCOMPLETE_GITHUB_OBSERVATION/);
  expect(await h.list(h.a)).toEqual(before);
  expect(await h.observe(3, prView)).toEqual({revision:4, updatedLinks:0});
});

test("incorrect repository, PR identity, timestamp, consent and cursor cannot consume a PR observation", async () => {
  const h = await setup();
  for (const wrong of [{url:baseUrl.replace("demo","other")}, {url:baseUrl.replace("/34","/99")},
    {url:baseUrl + "/files"}, {updatedAt:"2026-02-30T00:00:00Z"}, {updatedAt:"2026-11-27"},
    {state:"removed"}, {reviewDecision:"COMMENTED"}]) {
    await expect(h.observe(0, {...prView, ...wrong})).rejects.toThrow();
  }
  for (const extra of [{accountId:"other"}, {expectedConnectionRevision:0}, {requestCursor:"stale"},
    {repository:"other/demo"}]) {
    await expect(h.observe(0, prView, extra)).rejects.toThrow();
  }
  expect(await h.observe(0, {...prView, reviewDecision:null})).toEqual({revision:1, updatedLinks:0});
  await expect(h.observe(0, prView)).rejects.toThrow();
  await expect(h.observe(1, prView, {cursor:"1"})).rejects.toThrow();
  expect(await h.observe(1, prView, {cursor:null})).toEqual({revision:2, updatedLinks:0});
});

test("equal-time partial PR reads keep unselected fields and advance the cursor", async () => {
  const h = await setup();
  await h.link(h.a, { kind: "link.add", publicId: "first", url: baseUrl });
  const sourceUpdatedAt = Date.parse(prView.updatedAt);
  await h.apply(0, [{ number: 34, state: "open", review: "approved", checks: "passed", sourceUpdatedAt }]);
  const first = await h.list(h.a);
  await h.link(h.b, { kind: "link.add", publicId: "second", url: baseUrl });

  // An explicit clear would disagree with the stored review at this timestamp.
  await expect(h.observe(1, { ...prView, reviewDecision: null })).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
  expect(await h.observe(1, prView)).toEqual({ revision: 2, updatedLinks: 1 });
  expect(await h.list(h.a)).toEqual(first);
  expect((await h.list(h.b))[0].pullRequest).toMatchObject({ state: "open", review: "approved", checks: "passed", sourceUpdatedAt });
  expect(await h.observe(2, { ...prView, reviewDecision: "APPROVED" })).toEqual({ revision: 3, updatedLinks: 0 });
  await expect(h.observe(3, { ...prView, state: "CLOSED" })).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
});

test.each(["missing", "assigned elsewhere"])("cached PR details stay private when the stored credential is %s", async condition => {
  const h = await setup();
  for (const [task, publicId] of [[h.a, "active"], [h.b, "archived"]] as const) {
    await h.link(task, { kind: "link.add", publicId, url: baseUrl, label: "Manual PR link" });
  }
  await h.apply(0, [merged]);
  await h.t.run(({ db }) => db.patch(h.b, { status: "archived" }));
  for (const task of [h.a, h.b]) expect((await h.list(task))[0].pullRequest).toMatchObject({ state: "merged" });
  await h.t.run(async ({ db }) => {
    const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", h.connectionId)).unique();
    if (condition === "missing") await db.delete(secret!._id);
    else {
      const other = await db.insert("integrationConnections", { ...recordVersion, workspaceId: h.workspaceId, userId: h.owner,
        publicId: "second", provider: "github", accountId: "another-installation", scopeIds: ["Test-Org/Demo"], state: "active" });
      await db.patch(secret!._id, { connectionId: other });
    }
  });
  for (const task of [h.a, h.b]) {
    const [link] = await h.list(task);
    expect(link).toMatchObject({ canonicalUrl: baseUrl, label: "Manual PR link", editable: true });
    expect(link).not.toHaveProperty("githubRefresh");
    expect(link).not.toHaveProperty("pullRequest");
  }
});

test("one merged PR enriches two editable manual links without changing either task or sharing private status", async () => {
  const h = await setup();
  const deepUrl = "https://github.com/Test-Org/Demo/pull/34/files#diff-example";
  await h.link(h.a, {kind:"link.add", publicId:"a", url:deepUrl, label:"Source"});
  await h.link(h.b, {kind:"link.add", publicId:"b", url:baseUrl});
  const before = await h.t.run(({db}) => db.query("tasks").collect());
  expect(await h.apply(0, [merged, {...merged, number: 99}])).toMatchObject({revision:1, updatedLinks:2});
  for (const task of [h.a, h.b]) {
    expect(await h.list(task)).toMatchObject([{editable:true, pullRequest:{state:"merged", review:"approved", checks:"passed", followUp:"merged"}}]);
    expect((await h.list(task, h.reader))[0]).not.toHaveProperty("pullRequest");
  }
  expect((await h.list(h.a))[0]).toMatchObject({label:"Source",canonicalUrl:deepUrl});
  expect(await h.t.run(({db}) => db.query("tasks").collect())).toEqual(before);
  expect(await h.t.run(({db}) => db.query("externalLinks").collect())).toHaveLength(2);
  await h.link(h.a, {kind:"link.edit", publicId:"a", expectedRevision:(await h.list(h.a))[0].revision, url:baseUrl.replace("/34","/80")});
  expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
  await h.t.run(({db}) => db.patch(h.connectionId,{state:"paused"}));
  expect((await h.list(h.b))[0]).not.toHaveProperty("pullRequest");
  await expect(h.apply(1,[merged])).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
});

test("replayed and late observations leave links unchanged and removal prevents stale resurrection", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"a", url:baseUrl});
  await h.apply(0, [merged]);
  await expect(h.apply(0, [merged])).rejects.toThrow(/REVISION_CONFLICT/);
  expect(await h.apply(1, [merged])).toMatchObject({updatedLinks:0});
  expect(await h.apply(2, [{...merged, sourceUpdatedAt:220,state:"open"}])).toMatchObject({updatedLinks:0});
  expect((await h.list(h.a))[0].pullRequest.sourceUpdatedAt).toBe(merged.sourceUpdatedAt);
  await expect(h.apply(3, [{...merged, state:"open"}])).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
  await h.apply(3, [{number:34, state:"removed", sourceUpdatedAt:300}]);
  expect(await h.apply(4,[merged])).toMatchObject({updatedLinks:0});
  expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
  expect((await h.list(h.a))[0].canonicalUrl).toBe(baseUrl);
});

test("scope, checks consent and strict normalized shape are required before the checkpoint advances", async () => {
  const h = await setup(false);
  await h.link(h.a,{kind:"link.add",publicId:"a",url:baseUrl});
  await expect(h.apply(0,[merged])).rejects.toThrow(/GITHUB_CHECKS_SCOPE/);
  const basic = {number:34, state:"open", sourceUpdatedAt:25, review:"changes_requested"};
  await expect(h.apply(0, [basic], { accountId: "different-installation" })).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  await expect(h.apply(0,[basic],{repository:"Other/Demo"})).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
  await expect(h.apply(0,[{...basic, body:"private payload"}])).rejects.toThrow();
  await expect(h.apply(0,[basic,basic])).rejects.toThrow(/INVALID_GITHUB_PAGE/);
  expect(await h.apply(0,[basic])).toMatchObject({revision:1,updatedLinks:1});
  expect((await h.list(h.a))[0].pullRequest).toEqual({state:"open",review:"changes_requested",followUp:"changes_requested",sourceUpdatedAt:25,lane:"review"});
});

test("old canonical references work immediately and a bounded backfill handles earlier deep links", async () => {
  const h = await setup();
  await h.t.run(async ({db}) => {
    for (const [publicId,canonicalUrl] of [["base",baseUrl],["legacy",baseUrl.replace("demo","Demo")+"/checks"],["other","https://example.org/a"]]) {
      await db.insert("externalLinks",{...recordVersion,workspaceId:h.workspaceId,taskId:h.a,publicId,canonicalUrl,provider:"url",relationship:"reference"});
    }
  });
  expect(await h.apply(0,[merged])).toMatchObject({updatedLinks:1});
  expect(await h.t.mutation(anyApi.githubSync.backfillLinks,{...h.scope,cursor:null})).toMatchObject({updated:1,isDone:true});
  expect(await h.apply(1,[merged])).toMatchObject({updatedLinks:1});
  expect((await h.list(h.a)).filter((row:{pullRequest?:unknown})=>row.pullRequest)).toHaveLength(2);
});

test("a newly added link cannot resurrect a PR from an out-of-order observation after removal", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"first", url:baseUrl});
  await h.apply(0, [{number:34,state:"removed",sourceUpdatedAt:500}]);
  await h.link(h.b, {kind:"link.add", publicId:"later", url:baseUrl});
  await h.apply(1, [merged]);
  expect((await h.list(h.b))[0]).not.toHaveProperty("pullRequest");
  const links = await h.t.run(({db}) => db.query("externalLinks").collect());
  expect(links.map(link => link.githubPullRequest?.sourceUpdatedAt)).toEqual([500,500]);
});

test("disconnect and purge clear cached PR state but preserve user-entered links, tasks and follow-up decisions", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"keep", url:baseUrl, label:"My reference"});
  await h.link(h.b, {kind:"link.add", publicId:"remove", url:baseUrl});
  await h.apply(0, [merged]);
  await h.link(h.b, {kind:"link.remove", publicId:"remove", expectedRevision:(await h.list(h.b))[0].revision});
  const user = h.t.withIdentity({subject:h.owner});
  const args = {workspaceId:h.workspaceId, publicId:"git", expectedRevision:1, operationId:crypto.randomUUID()};
  await user.mutation(anyApi.connections.disconnect,args);
  expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
  await user.mutation(anyApi.connections.purgePage,{...args,expectedRevision:2,operationId:crypto.randomUUID()});
  const links = await h.t.run(({db}) => db.query("externalLinks").collect());
  expect(links.every(link => !link.githubPullRequest)).toBe(true);
  expect(await h.list(h.a)).toMatchObject([{editable:true,label:"My reference",canonicalUrl:baseUrl}]);
  expect(await h.list(h.b)).toEqual([]);
  expect((await h.t.run(({db}) => db.get(h.a)))?.status).toBe("ready");
});

test("disconnect and paged purge retire refresh diagnostics even for links that never received PR metadata", async () => {
  const h = await setup();
  const owner = h.t.withIdentity({subject:h.owner});
  const deadline = Date.now() + 60_000;
  await h.t.run(async ({db}) => {
    await db.patch(h.connectionId, {githubRateLimitedUntil:deadline});
    for (let n = 1; n <= 34; n++) {
      const key = "test-org/demo#" + n;
      await db.insert("externalLinks", {...recordVersion, workspaceId:h.workspaceId, taskId:h.a,
        publicId:"manual-" + n, canonicalUrl:"https://github.com/test-org/demo/pull/" + n,
        relationship:"reference", provider:"url", githubPrKey:key,
        githubRefreshJob:{connectionId:h.connectionId, connectionRevision:1, linkRevision:1, ownerId:h.owner,
          targetKey:key, failures:1, lastResult:"rate_limited", lastResultAt:Date.now(), retryAt:deadline}});
    }
  });
  const connection = () => h.t.run(({db}) => db.get(h.connectionId));
  const links = () => h.t.run(({db}) => db.query("externalLinks").collect());
  await h.link(h.a, {kind:"link.edit",publicId:"manual-34",expectedRevision:1,url:"https://example.org/manual"});
  expect((await links()).find(row => row.publicId === "manual-34")?.githubRefreshJob).toBeUndefined();
  const args = {workspaceId:h.workspaceId, publicId:"git"};
  await owner.mutation(anyApi.connections.disconnect, {...args,expectedRevision:1,operationId:crypto.randomUUID()});
  expect((await connection())?.githubRateLimitedUntil).toBeUndefined();
  await owner.mutation(anyApi.connections.purgePage, {...args,expectedRevision:2,operationId:crypto.randomUUID()});
  expect((await connection())?.purgeComplete).toBe(false);
  expect((await links()).filter(row => row.githubRefreshJob)).toHaveLength(1);
  await owner.mutation(anyApi.connections.purgePage, {...args,expectedRevision:3,operationId:crypto.randomUUID()});
  expect((await connection())?.purgeComplete).toBe(true);
  const remaining = await links();
  expect(remaining).toHaveLength(34);
  expect(remaining.every(row => !row.githubRefreshJob && row.canonicalUrl && !row.removedAt)).toBe(true);
});

test("a narrower GitHub grant takes over only after the previous source disconnects", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"reference", url:baseUrl});
  await h.apply(0, [merged]);
  const storedLink = () => h.t.run(({db}) => db.query("externalLinks").unique());
  const original = await storedLink();
  const replacementId = await h.t.run(async ({db}) => {
    const scopes = ["pull_requests:read"];
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId:h.workspaceId,
      userId:h.owner, publicId:"second", provider:"github", state:"active", accountId:"second-install",
      scopeIds:[h.scope.repository], requestedScopes:scopes, grantedScopes:scopes });
    const secretRef = await db.insert("integrationSecrets", {connectionId:id, revision:1, sealed:"fixture", iv:"fixture"});
    await db.patch(id,{secretRef});
    return id;
  });
  const observation = {number:34, state:"open", review:"required", sourceUpdatedAt:merged.sourceUpdatedAt};
  const apply = (revision: number) => h.apply(revision, [observation], {connectionId:replacementId, accountId:"second-install"});
  let revision = 0;
  for (const state of ["active","paused","reauthorization_required"] as const) {
    await h.t.run(({db}) => db.patch(h.connectionId, {state}));
    expect(await apply(revision++)).toMatchObject({updatedLinks:0});
    expect(await storedLink()).toEqual(original);
  }
  const owner = h.t.withIdentity({subject:h.owner});
  await owner.mutation(anyApi.connections.disconnect, {workspaceId:h.workspaceId, publicId:"git",
    expectedRevision:1, operationId:crypto.randomUUID()});
  expect(await apply(revision++)).toMatchObject({updatedLinks:1});
  const replaced = await storedLink();
  expect(replaced?.githubPullRequest).toEqual({...observation, connectionId:replacementId, repository:h.scope.repository});
  expect(await apply(revision)).toMatchObject({updatedLinks:0});
  await owner.mutation(anyApi.connections.purgePage, {workspaceId:h.workspaceId, publicId:"git",
    expectedRevision:2, operationId:crypto.randomUUID()});
  expect(await storedLink()).toEqual(replaced);
});

test("oversized fanout rejects the page atomically, preserving earlier link data and checkpoint", async () => {
  const h = await setup();
  await h.link(h.a, {kind:"link.add", publicId:"first", url:baseUrl});
  await h.t.run(async ({db}) => {
    for (let i = 0; i < 200; i++) await db.insert("externalLinks", {...recordVersion,
      workspaceId:h.workspaceId, taskId:h.b, publicId:"b-"+i, provider:"url",relationship:"reference",
      githubPrKey:"test-org/demo#99", canonicalUrl:baseUrl.replace("/34", "/99")});
  });
  await expect(h.apply(0,[merged,{...merged,number:99}])).rejects.toThrow(/GITHUB_LINK_LIMIT/);
  expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
  expect(await h.apply(0,[merged])).toMatchObject({revision:1,updatedLinks:1});
});

test("restored provider references count toward the page lookup limit across PRs", async () => {
  const h = await setup();
  await h.link(h.a, { kind: "link.add", publicId: "manual", url: baseUrl });
  const otherUrl = baseUrl.replace("/34", "/99");
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 200; i++) {
      await db.insert("externalLinks", { ...recordVersion, workspaceId: h.workspaceId, taskId: h.b,
        publicId: "restored-" + i, provider: "github", relationship: "reference", canonicalUrl: otherUrl });
    }
  });
  const other = { ...merged, number: 99 };
  await expect(h.apply(0, [other, merged])).rejects.toThrow(/GITHUB_LINK_LIMIT/);
  expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
  expect(await h.apply(0, [other])).toMatchObject({ revision: 1, updatedLinks: 0 });
  expect(await h.apply(1, [merged])).toMatchObject({ revision: 2, updatedLinks: 1 });
});

test("manual GitHub refresh is offered only to the owner of a matching authorized source", async () => {
  const h = await setup(false);
  await h.link(h.b, {kind: "link.add", publicId: "first", url: baseUrl});
  await h.link(h.b, {kind: "link.add", publicId: "other", url: baseUrl.replace("test-org", "elsewhere")});
  const rows = await h.list(h.b);
  expect(rows.find((row: {publicId: string}) => row.publicId === "first").githubRefresh)
    .toEqual({connectionPublicId: "git", connectionRevision: 1, state: "ready"});
  expect(rows.find((row: {publicId: string}) => row.publicId === "other")).not.toHaveProperty("githubRefresh");
  expect(await h.list(h.b, h.reader)).not.toEqual(expect.arrayContaining([expect.objectContaining({githubRefresh: expect.anything()})]));
});

async function refreshFixture(checks = false) {
  const h = await setup(checks);
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  reader.mockReset();
  for (const [publicId, number] of [["first", 34], ["second", 51]] as const) {
    await h.link(h.a, {kind: "link.add", publicId, url: baseUrl.replace("34", String(number))});
  }
  await h.t.run(async ({db}) => {
    const source = (await db.get(h.connectionId))!;
    const envelope = await sealProviderTokens(source, 1, {accessToken: "inert-local-value"});
    const secret = (await db.query("integrationSecrets").first())!;
    await db.patch(secret._id, envelope);
  });
  const args = {workspaceId: h.workspaceId, taskId: h.a, linkPublicId: "first",
    expectedRevision: 1, connectionPublicId: "git", expectedConnectionRevision: 1, operationId: crypto.randomUUID()};
  const request = (extra = {}, subject = h.owner) => h.t.withIdentity({subject}).mutation(anyApi.githubRefresh.request, {...args, ...extra});
  return {...h, args, request};
}

const headOid = "a".repeat(40);

type RefreshFixture = Awaited<ReturnType<typeof refreshFixture>>;
async function readLink(h: RefreshFixture, observation: GithubPrObservation, taskId = h.a, linkPublicId = "first") {
  const current = (await h.list(taskId)).find((row: {publicId: string}) => row.publicId === linkPublicId);
  if (current.githubRefresh.retryAt) vi.setSystemTime(current.githubRefresh.retryAt);
  reader.mockResolvedValueOnce({kind: "success", observation});
  await h.request({taskId, linkPublicId, expectedRevision: current.revision, expectedConnectionRevision: current.githubRefresh.connectionRevision,
    operationId: crypto.randomUUID()});
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  return (await h.list(taskId)).find((row: {publicId: string}) => row.publicId === linkPublicId);
}

test("a lane change alone on the same PR version is confirmed as a new revision", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    const quiet = {draft: false, queued: false, approved: false, feedback: false};
    const initial = {...prView, state: "OPEN" as const, reviewDecision: null, checks: null, headOid, lane: quiet};
    const first = await readLink(h, initial);
    expect(first).toMatchObject({revision: 2, pullRequest: {lane: "progress"}});
    expect(await readLink(h, initial)).toMatchObject({revision: 2});
    const queued = await readLink(h, {...initial, lane: {...quiet, queued: true}});
    expect(queued).toMatchObject({revision: 3, pullRequest: {lane: "merging"}, githubRefresh: {lastResult: "confirmed"}});
    const draft = await readLink(h, {...initial, lane: {...quiet, draft: true, feedback: true}});
    expect(draft).toMatchObject({revision: 4, pullRequest: {lane: "review", draft: true}});
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a direct read confirms changed signals on the same head and PR timestamp without consuming the repository cursor", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    await h.apply(0, []);
    const untouched = () => h.t.run(async ({db}) => ({
      task: await db.get(h.a), checkpoints: await db.query("syncCheckpoints").collect(),
    }));
    const before = await untouched();
    const initial = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const, checks: "pending" as const, headOid};
    const refresh = (observation: GithubPrObservation) => readLink(h, observation);
    const first = await refresh(initial);
    expect(reader).toHaveBeenCalledWith({repository: "Test-Org/Demo", number: 34, includeChecks: true}, "inert-local-value");
    expect(first).toMatchObject({revision: 2, pullRequest: {checks: "pending"}, githubRefresh: {lastResult: "confirmed"}});
    expect(await refresh(initial)).toMatchObject({revision: 2, githubRefresh: {lastResult: "confirmed"}});
    const newer = "2026-11-28T10:00:00Z";
    for (const observation of [
      {...initial, checks: "failed" as const, headOid: "b".repeat(40)},
      {...initial, headOid: undefined},
      {...initial, headOid: "short"},
      {...initial, state: "CLOSED" as const},
      {...initial, updatedAt: "2026-11-26T10:00:00Z", checks: "passed" as const},
      {...initial, updatedAt: newer, checks: undefined},
      {...initial, updatedAt: newer, reviewDecision: undefined, checks: "failed" as const},
    ]) {
      expect(await refresh(observation)).toMatchObject({revision: 2, pullRequest: first.pullRequest, githubRefresh: {lastResult: "unavailable"}});
    }
    const changed = await refresh({...initial, checks: "failed"});
    expect(changed).toMatchObject({revision: 3, pullRequest: {checks: "failed", followUp: "checks_failed"}, githubRefresh: {lastResult: "confirmed"}});
    const cleared = await refresh({...initial, reviewDecision: null, checks: null});
    expect(cleared).toMatchObject({revision: 4, pullRequest: {followUp: null}, githubRefresh: {lastResult: "confirmed"}});
    expect(cleared.pullRequest).not.toHaveProperty("checks");
    expect(cleared.pullRequest).not.toHaveProperty("review");
    expect(cleared.pullRequest.sourceUpdatedAt).toEqual(first.pullRequest.sourceUpdatedAt);
    expect(JSON.stringify(cleared)).not.toContain(headOid);
    expect(await untouched()).toEqual(before);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("PR-only direct review changes leave equal-version normalized replays idempotent", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    const baseline = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const};
    await h.observe(0, baseline);
    const changed = await readLink(h, {...baseline, reviewDecision: "CHANGES_REQUESTED"});
    expect(changed).toMatchObject({revision: 3, githubRefresh: {lastResult: "confirmed"},
      pullRequest: {review: "changes_requested", followUp: "changes_requested", sourceUpdatedAt: Date.parse(prView.updatedAt)}});
    expect(await h.observe(1, baseline)).toEqual({revision: 2, updatedLinks: 0});
    await expect(h.observe(2, {...baseline, reviewDecision: "CHANGES_REQUESTED"})).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
    expect((await h.list(h.a))[0]).toEqual(changed);
    expect((await h.list(h.a, h.reader))[0]).not.toHaveProperty("pullRequest");
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a focused observation on a duplicate PR leaves siblings private and a newer complete importer snapshot retires it", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    await h.link(h.b, {kind: "link.add", publicId: "sibling", url: baseUrl});
    const baseline = {number: 34, state: "open", sourceUpdatedAt: Date.parse(prView.updatedAt), review: "required"};
    await h.apply(0, [baseline]);
    const direct = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const, checks: "failed" as const, headOid};
    const changed = await readLink(h, direct);
    expect(changed).toMatchObject({revision: 3, pullRequest: {review: "approved", checks: "failed"}});
    const [sibling] = await h.list(h.b);
    expect(sibling.pullRequest).toEqual({state: "open", sourceUpdatedAt: baseline.sourceUpdatedAt, review: "required", followUp: "review_required", lane: "progress"});
    expect(await h.apply(1, [baseline])).toEqual({revision: 2, updatedLinks: 0});
    await expect(h.apply(2, [{...baseline, checks: "failed"}])).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
    expect((await h.list(h.a))[0]).toEqual(changed);
    await expect(h.observe(2, {...prView, reviewDecision: null, updatedAt: "2026-11-28T10:00:00Z"}))
      .rejects.toThrow(/INCOMPLETE_GITHUB_OBSERVATION/);
    await h.apply(2, [{...baseline, sourceUpdatedAt: baseline.sourceUpdatedAt + 1000, checks: "passed"}]);
    for (const task of [h.a, h.b]) {
      expect((await h.list(task))[0].pullRequest).toEqual({state: "open", sourceUpdatedAt: baseline.sourceUpdatedAt + 1000,
        review: "required", checks: "passed", followUp: "review_required", lane: "progress"});
    }
    expect((await readLink(h, direct)).githubRefresh.lastResult).toBe("unavailable");
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test.each(["first", "sibling"])("a late background disagreement cannot undo or block the newer observation on %s", async refreshedId => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    await h.link(h.b, {kind: "link.add", publicId: "sibling", url: baseUrl});
    await h.observe(0, {...prView, reviewDecision: "REVIEW_REQUIRED"});
    const newer = {...prView, state: "MERGED" as const, reviewDecision: "APPROVED" as const,
      updatedAt: "2026-11-27T10:01:00Z"};
    const refreshed = await readLink(h, newer, refreshedId === "first" ? h.a : h.b, refreshedId);
    expect(refreshed.pullRequest).toMatchObject({state: "merged", followUp: "merged"});

    expect(await h.observe(1, {...prView, reviewDecision: "CHANGES_REQUESTED"})).toEqual({revision: 2, updatedLinks: 1});
    for (const [task, id] of [[h.a, "first"], [h.b, "sibling"]] as const) {
      const item = (await h.list(task)).find((row: {publicId: string}) => row.publicId === id);
      expect(item.pullRequest).toEqual(refreshed.pullRequest);
    }
    await expect(h.observe(2, {...newer, state: "CLOSED"})).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
    expect(await h.observe(2, newer)).toEqual({revision: 3, updatedLinks: 0});
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a new link adopts the sibling's versioned baseline and can confirm its own signals on the same head", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    const initial = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const, checks: "pending" as const, headOid};
    await readLink(h, initial);
    await h.link(h.b, {kind: "link.add", publicId: "sibling", url: baseUrl});
    const siblingRead = (observation: GithubPrObservation) => readLink(h, observation, h.b, "sibling");
    const conflicting = await siblingRead({...initial, checks: "failed", headOid: "b".repeat(40)});
    expect(conflicting).toMatchObject({revision: 1, githubRefresh: {lastResult: "unavailable"}});
    expect(conflicting).not.toHaveProperty("pullRequest");
    const changed = await siblingRead({...initial, checks: "failed"});
    expect(changed).toMatchObject({revision: 2, pullRequest: {checks: "failed"}, githubRefresh: {lastResult: "confirmed"}});
    expect((await h.list(h.a))[0].pullRequest.checks).toBe("pending");
    const baseline = {number: 34, state: "open", sourceUpdatedAt: Date.parse(prView.updatedAt), review: "approved", checks: "pending"};
    expect(await h.apply(0, [baseline])).toEqual({revision: 1, updatedLinks: 0});
    await expect(h.apply(1, [{...baseline, checks: "failed"}])).rejects.toThrow(/GITHUB_VERSION_CONFLICT/);
    expect((await h.list(h.b))[0]).toEqual(changed);
    expect(await siblingRead({...initial, updatedAt: "2026-11-28T10:00:00Z", headOid: "b".repeat(40), checks: "passed"}))
      .toMatchObject({revision: 3, pullRequest: {checks: "passed"}});
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("narrowing the grant retires private head evidence without blocking a newer PR-only observation", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    await h.observe(0, {...prView, reviewDecision: "APPROVED"});
    const read = await readLink(h, {...prView, state: "OPEN", reviewDecision: "CHANGES_REQUESTED", headOid, checks: "failed"});
    expect(read.pullRequest).toMatchObject({review: "changes_requested", checks: "failed"});
    await h.t.run(({db}) => db.patch(h.connectionId, {revision: 2, requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"]}));
    const [narrowed] = await h.list(h.a);
    expect(narrowed.pullRequest).toEqual({state: "open", review: "approved", followUp: null, sourceUpdatedAt: Date.parse(prView.updatedAt), lane: "approved"});
    await h.observe(1, {...prView, updatedAt: "2026-11-28T10:00:00Z", reviewDecision: null}, {expectedConnectionRevision: 2});
    expect((await h.list(h.a))[0].pullRequest).toEqual({state: "open", followUp: null, sourceUpdatedAt: Date.parse("2026-11-28T10:00:00Z"), lane: "progress"});
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a direct PR-only read after in-place grant narrowing can advance a baseline first seeded with checks", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    const initial = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const};
    const first = await readLink(h, {...initial, headOid, checks: "failed"});
    expect(first.pullRequest.checks).toBe("failed");
    const untouched = () => h.t.run(async ({db}) => ({task: await db.get(h.a), cursors: await db.query("syncCheckpoints").collect()}));
    const before = await untouched();
    await h.t.run(async ({db}) => {
      const scopes = ["pull_requests:read"];
      await db.patch(h.connectionId, {revision: 2, requestedScopes: scopes, grantedScopes: scopes});
      const source = (await db.get(h.connectionId))!;
      const envelope = await sealProviderTokens(source, 2, {accessToken: "inert-local-value"});
      const secret = (await db.query("integrationSecrets").unique())!;
      await db.patch(secret._id, {...envelope, revision: 2});
    });
    const newer = {...initial, updatedAt: "2026-11-28T10:00:00Z", reviewDecision: "CHANGES_REQUESTED" as const};
    await expect(h.observe(0, newer, {expectedConnectionRevision: 2})).rejects.toThrow(/INCOMPLETE_GITHUB_OBSERVATION/);
    await readLink(h, initial);
    const latest = await readLink(h, newer);
    expect(latest).toMatchObject({revision: 3, githubRefresh: {lastResult: "confirmed"}, pullRequest: {
      review: "changes_requested", sourceUpdatedAt: Date.parse(newer.updatedAt)}});
    const scopes = ["pull_requests:read", "checks:read"];
    await h.t.run(({db}) => db.patch(h.connectionId, {revision: 3, requestedScopes: scopes, grantedScopes: scopes}));
    expect((await h.list(h.a))[0].pullRequest).not.toHaveProperty("checks");
    expect(await untouched()).toEqual(before);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test.each(["replacement request", "background import"] as const)("a delayed read cannot overwrite a %s", async newer => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    const observation = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const, checks: "pending" as const, headOid};
    await h.request();
    const link = (await h.t.run(({db}) => db.query("externalLinks").filter(q => q.eq(q.field("publicId"), "first")).unique()))!;
    const job = {linkId: link._id, operationId: h.args.operationId};
    const {grant} = await h.t.mutation(anyApi.githubRefresh.start, job);
    if (newer === "replacement request") {
      vi.setSystemTime(link.githubRefreshJob!.retryAt! + 1);
      await readLink(h, {...observation, checks: "passed"});
    } else {
      await h.apply(0, [{number: 34, state: "open", review: "approved", checks: "passed", sourceUpdatedAt: Date.parse(prView.updatedAt) + 1}]);
    }
    const [confirmed] = await h.list(h.a);
    expect(confirmed.pullRequest.checks).toBe("passed");
    await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant, outcome: {kind: "success", observation}});
    expect((await h.list(h.a))[0]).toEqual(confirmed);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("backup, link retargeting and source purge preserve manual URLs and exclude private direct reads", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    const initial = {...prView, state: "OPEN" as const, reviewDecision: "APPROVED" as const, headOid, checks: "failed" as const};
    const first = await readLink(h, initial);
    await readLink(h, {...initial, url: baseUrl.replace("34", "51"), number: 51}, h.a, "second");
    const backup = await h.t.run(async ({db}) => readBackup(db, (await db.get(h.workspaceId))!));
    for (const link of backup.externalLinks) {
      expect(link.canonicalUrl).toContain("/pull/");
      expect(link).not.toHaveProperty("githubPullRequest");
      expect(link).not.toHaveProperty("githubRefreshJob");
    }
    expect(JSON.stringify(backup)).not.toContain(headOid);
    const editedUrl = baseUrl.replace("/34", "/85");
    await h.link(h.a, {kind: "link.edit", publicId: "first", expectedRevision: first.revision, url: editedUrl});
    expect((await h.list(h.a))[0]).not.toHaveProperty("pullRequest");
    const owner = h.t.withIdentity({subject: h.owner});
    const args = {workspaceId: h.workspaceId, publicId: "git"};
    await owner.mutation(anyApi.connections.disconnect, {...args, expectedRevision: 1, operationId: crypto.randomUUID()});
    expect((await h.list(h.a))[1]).not.toHaveProperty("pullRequest");
    await owner.mutation(anyApi.connections.purgePage, {...args, expectedRevision: 2, operationId: crypto.randomUUID()});
    const links = await h.t.run(({db}) => db.query("externalLinks").collect());
    expect(links.map(link => link.canonicalUrl)).toEqual([editedUrl, baseUrl.replace("34", "51")]);
    expect(links.every(link => !link.githubPullRequest && !link.githubRefreshJob)).toBe(true);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test.each(["failed", null] as const)("a PR-only owner grant rejects unsolicited CI evidence (%s)", async checks => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockResolvedValueOnce({kind: "success", observation: {...prView, state: "OPEN", reviewDecision: null, checks}});
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader.mock.calls[0][0].includeChecks).toBeFalsy();
    const [first] = await h.list(h.a);
    expect(first).toMatchObject({revision: 1, githubRefresh: {lastResult: "unavailable"}});
    expect(first).not.toHaveProperty("pullRequest");
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a checks job loses authorization when its grant narrows even at the same connection revision", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture(true);
    await h.request();
    const first = (await h.t.run(({db}) => db.query("externalLinks").filter(q => q.eq(q.field("publicId"), "first")).unique()))!;
    const job = {linkId: first._id, operationId: h.args.operationId};
    const prepared = await h.t.mutation(anyApi.githubRefresh.start, job);
    const args = {...job, grant: prepared.grant};
    expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, args)).toBe(true);
    await h.t.run(({db}) => db.patch(h.connectionId, {requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"]}));
    expect(await h.t.mutation(anyApi.githubRefresh.stillAuthorized, args)).toBe(false);
    await h.t.mutation(anyApi.githubRefresh.finish, {...args, outcome: {kind: "success",
      observation: {...prView, reviewDecision: null, checks: "passed"}}});
    const stored = await h.t.run(({db}) => db.get(first._id));
    expect(stored?.revision).toBe(first.revision);
    expect(stored?.githubPullRequest).toBeUndefined();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("two owner refreshes use distinct link jobs and leave the repository cursor, sibling, and task alone", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    await h.link(h.b, {kind: "link.add", publicId: "sibling", url: baseUrl});
    await h.apply(0, []);
    const stored = () => h.t.run(async ({db}) => ({task: await db.get(h.a), checkpoints: await db.query("syncCheckpoints").collect()}));
    const before = await stored();
    reader.mockImplementation(async ({number, repository}, token) => {
      expect(repository).toBe("Test-Org/Demo");
      expect(token).toBe("inert-local-value");
      return {kind: "success", observation: {...prView, state: "MERGED", number, url: baseUrl.replace("34", String(number)), reviewDecision: "APPROVED"}};
    });
    expect(await h.request()).toEqual({status: "queued"});
    expect(await h.request({operationId: crypto.randomUUID()})).toEqual({status: "coalesced"});
    await h.request({linkPublicId: "second", operationId: crypto.randomUUID()});
    expect((await h.list(h.a))[0].githubRefresh.state).toBe("queued");
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader).toHaveBeenCalledTimes(2);
    for (const link of await h.list(h.a)) expect(link).toMatchObject({revision: 2, pullRequest: {state: "merged", review: "approved"}});
    expect((await h.list(h.b))[0]).not.toHaveProperty("pullRequest");
    expect(await stored()).toEqual(before);
    await h.request();
    expect(reader).toHaveBeenCalledTimes(2);
    await expect(h.request({linkPublicId: "second"})).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a provider rate limit fences sibling refreshes while link failures and exhausted recovery stay local", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockResolvedValueOnce({kind: "rate_limited", retryAfterMs: 120_000});
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    let rows = await h.list(h.a);
    expect(rows.map((row: {githubRefresh: {state: string}}) => row.githubRefresh.state)).toEqual(["cooldown", "cooldown"]);
    await expect(h.request({linkPublicId: "second", operationId: crypto.randomUUID()})).rejects.toThrow(/SYNC_DEFERRED/);
    vi.setSystemTime(rows[0].githubRefresh.retryAt);
    reader.mockResolvedValue({kind: "transient"});
    for (let attempt = 2; attempt <= 5; attempt++) {
      await h.request({operationId: crypto.randomUUID()});
      await h.t.finishAllScheduledFunctions(vi.runAllTimers);
      rows = await h.list(h.a);
      expect(rows[0].githubRefresh.state).toBe(attempt === 5 ? "exhausted" : "cooldown");
      expect(rows[1].githubRefresh.state).toBe("ready");
      await expect(h.request({operationId: crypto.randomUUID()})).rejects.toThrow(attempt === 5 ? /SYNC_EXHAUSTED/ : /SYNC_DEFERRED/);
      vi.setSystemTime(rows[0].githubRefresh.retryAt);
    }
    expect(await h.request({operationId: crypto.randomUUID()})).toEqual({status: "queued"});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await h.list(h.a))[0].githubRefresh.state).toBe("cooldown");
    expect(reader).toHaveBeenCalledTimes(6);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("failed manual refresh keeps cached checks and reports the last outcome without provider text", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockResolvedValue({kind: "success", observation: {...prView, state: "OPEN", reviewDecision: "APPROVED"}});
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    let [row] = await h.list(h.a);
    expect(row.githubRefresh).toMatchObject({state: "cooldown", lastResult: "confirmed", lastResultAt: expect.any(Number)});
    const confirmedAt = row.githubRefresh.lastResultAt;
    const prior = row.pullRequest;
    await h.t.run(async ({db}) => {
      const link = (await db.query("externalLinks").filter(q => q.eq(q.field("publicId"), "first")).unique())!;
      // A pre-upgrade confirmed job stored only its most recent outcome and time.
      const legacyJob = {...link.githubRefreshJob!};
      delete legacyJob.lastConfirmedAt;
      await db.patch(link._id, {githubPullRequest: {...link.githubPullRequest!, checks: "passed"}, githubRefreshJob: legacyJob});
    });
    vi.setSystemTime(row.githubRefresh.retryAt);
    reader.mockResolvedValue({kind: "success", observation: {...prView, updatedAt: "2026-11-28T10:00:00Z", state: "MERGED"}});
    await h.request({expectedRevision: row.revision, operationId: crypto.randomUUID()});
    expect((await h.list(h.a))[0].githubRefresh).toMatchObject({state: "queued", lastResult: "confirmed"});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    [row] = await h.list(h.a);
    expect(row.pullRequest).toEqual(prior);
    expect(row.githubRefresh).toMatchObject({lastResult: "unavailable", state: "cooldown", lastConfirmedAt: confirmedAt});
    expect(row.githubRefresh.lastResultAt).toBeGreaterThan(confirmedAt);
    expect(await h.t.run(async ({db}) => (await db.query("externalLinks").filter(q => q.eq(q.field("publicId"), "first")).unique())!
      .githubPullRequest?.checks)).toBe("passed");
    vi.setSystemTime(row.githubRefresh.retryAt);
    reader.mockResolvedValue({kind: "rate_limited", retryAfterMs: 60_000});
    await h.request({expectedRevision: row.revision, operationId: crypto.randomUUID()});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const [failed, untouched] = await h.list(h.a);
    expect(failed.githubRefresh).toMatchObject({lastResult: "rate_limited", lastConfirmedAt: confirmedAt});
    expect(untouched.githubRefresh).not.toHaveProperty("lastConfirmedAt");
    expect(untouched.githubRefresh).not.toHaveProperty("lastResult");
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("manual refresh reauthorizes before the provider read and before saving the observation", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    await expect(h.request({}, h.reader)).rejects.toThrow(/FORBIDDEN/);
    await expect(h.request({taskId: h.b})).rejects.toThrow(/NOT_FOUND/);
    await expect(h.request({expectedRevision: 2})).rejects.toThrow(/REVISION_CONFLICT/);
    await expect(h.request({connectionPublicId: "unrelated"})).rejects.toThrow(/INTEGRATION_UNAVAILABLE/);
    await expect(h.request({repository: "another/repo", number: 77})).rejects.toThrow();
    await h.request();
    await h.link(h.a, {kind: "link.edit", publicId: "first", expectedRevision: 1, url: baseUrl.replace("34", "52")});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader).not.toHaveBeenCalled();
    reader.mockImplementationOnce(async () => {
      await h.t.run(({db}) => db.patch(h.connectionId, {state: "disconnected", revision: 2}));
      return {kind: "success", observation: {...prView, number: 52, url: baseUrl.replace("34", "52"), state: "MERGED"}};
    });
    await h.request({expectedRevision: 2, operationId: crypto.randomUUID()});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader).toHaveBeenCalledTimes(1);
    const [row] = await h.list(h.a);
    expect(row.revision).toBe(2);
    expect(row).not.toHaveProperty("githubRefresh");
    expect(row).not.toHaveProperty("pullRequest");
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a queued sibling never reads after the installation reports a rate limit", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    const deadline = Date.now() + 120_000;
    await h.request();
    await h.request({linkPublicId: "second", operationId: crypto.randomUUID()});
    const first = (await h.t.run(({db}) => db.query("externalLinks").filter(q => q.eq(q.field("publicId"), "first")).unique()))!;
    const job = {linkId: first._id, operationId: h.args.operationId};
    const prepared = await h.t.mutation(anyApi.githubRefresh.start, job);
    expect(prepared).toHaveProperty("number", 34);
    expect(await h.t.mutation(anyApi.githubRefresh.start, job)).toBeNull();
    await h.t.mutation(anyApi.githubRefresh.finish, {...job, grant: prepared.grant, outcome: {kind: "rate_limited", retryAfterMs: 120_000}});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(reader).not.toHaveBeenCalled();
    const rows = await h.list(h.a);
    expect(rows[1].githubRefresh).toMatchObject({state: "cooldown", retryAt: rows[0].githubRefresh.retryAt});
    expect(rows[1].githubRefresh.retryAt).toBeGreaterThanOrEqual(deadline);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("manual refresh rejects ambiguous sources and GraphQL numbers outside Int32", async () => {
  const h = await setup(false);
  await h.link(h.a, {kind: "link.add", publicId: "huge", url: baseUrl.replace("/34", "/2147483648")});
  await h.link(h.a, {kind: "link.add", publicId: "small", url: baseUrl});
  expect((await h.list(h.a))[0]).not.toHaveProperty("githubRefresh");
  await h.t.run(async ({db}) => {
    const original = (await db.get(h.connectionId))!;
    const {_id: _originalId, _creationTime: _originalTime, ...fields} = original;
    const id = await db.insert("integrationConnections", {...fields, publicId: "second", accountId: "installation-2", secretRef: undefined});
    const secretRef = await db.insert("integrationSecrets", {connectionId: id, revision: 1, sealed: "fixture", iv: "fixture"});
    await db.patch(id, {secretRef});
  });
  expect((await h.list(h.a))[1]).not.toHaveProperty("githubRefresh");
  await h.observe(0, {...prView, reviewDecision: null});
  expect((await h.list(h.a))[1].githubRefresh.connectionPublicId).toBe("git");
});

test("reconfirming the same source version succeeds, while older and wrong-target responses keep the cached source time", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    await h.observe(0, {...prView, reviewDecision: "APPROVED"});
    const [baseline] = await h.list(h.a);
    for (const observation of [
      {...prView, reviewDecision: "APPROVED" as const},
      {...prView, updatedAt: "2026-11-26T10:00:00Z", state: "CLOSED" as const},
      {...prView, number: 51, url: baseUrl.replace("34", "51")},
    ]) {
      reader.mockResolvedValueOnce({kind: "success", observation: {...observation, state: observation.state as "OPEN" | "CLOSED"}});
      await h.request({expectedRevision: baseline.revision, operationId: crypto.randomUUID()});
      await h.t.finishAllScheduledFunctions(vi.runAllTimers);
      const [latest] = await h.list(h.a);
      expect(latest.pullRequest).toEqual(baseline.pullRequest);
      expect(latest.revision).toBe(baseline.revision);
      expect(latest.githubRefresh.lastResult).toBe(observation.number === prView.number && observation.updatedAt === prView.updatedAt
        ? "confirmed" : "unavailable");
      vi.setSystemTime(latest.githubRefresh.retryAt);
    }
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a focused read cannot confirm older source data than a sibling reference already holds", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    await h.observe(0, {...prView, reviewDecision: "APPROVED"});
    await h.link(h.b, {kind: "link.add", publicId: "later-reference", url: baseUrl});
    reader.mockResolvedValue({kind: "success", observation: {...prView, updatedAt: "2026-11-26T10:00:00Z", state: "CLOSED"}});
    await h.request({taskId: h.b, linkPublicId: "later-reference"});
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const [later] = await h.list(h.b);
    expect(later).not.toHaveProperty("pullRequest");
    expect(later).toMatchObject({revision: 1, githubRefresh: {lastResult: "unavailable"}});
    expect((await h.list(h.a))[0].pullRequest).toMatchObject({review: "approved"});
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test.each(["rate_limited", "unauthorized"] as const)("provider %s after the requested link is removed still fences the unchanged credential", async kind => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockImplementationOnce(async () => {
      await h.link(h.a, {kind: "link.remove", publicId: "first", expectedRevision: 1});
      return {kind, retryAfterMs: 90_000};
    });
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const [sibling] = await h.list(h.a);
    if (kind === "unauthorized") {
      expect(sibling).not.toHaveProperty("githubRefresh");
      expect((await h.t.run(({db}) => db.get(h.connectionId)))?.state).toBe("reauthorization_required");
    } else {
      expect(sibling.githubRefresh).toMatchObject({state: "cooldown"});
      await expect(h.request({linkPublicId: "second", operationId: crypto.randomUUID()})).rejects.toThrow(/SYNC_DEFERRED/);
    }
    expect(sibling).not.toHaveProperty("pullRequest");
    expect(reader).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test.each(["rotate", "revoke", "replace"] as const)("a delayed credential error cannot fence a different grant after %s", async change => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockImplementationOnce(async () => {
      await h.t.run(async ({db}) => {
        const source = (await db.get(h.connectionId))!;
        if (change === "revoke") await db.patch(source._id, {state: "disconnected", revision: 2});
        else {
          const secret = (await db.query("integrationSecrets").first())!;
          if (change === "rotate") {
            await db.patch(secret._id, {revision: secret.revision + 1});
            await db.patch(source._id, {revision: source.revision + 1});
          } else {
            await db.delete(secret._id);
            const next = await db.insert("integrationSecrets", {connectionId: source._id, revision: 1, iv: "replacement", sealed: "replacement"});
            await db.patch(source._id, {secretRef: next});
          }
        }
      });
      return {kind: "unauthorized"};
    });
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = (await h.t.run(({db}) => db.get(h.connectionId)))!;
    expect(row.state).toBe(change === "revoke" ? "disconnected" : "active");
    expect(row.githubRateLimitedUntil).toBeUndefined();
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});

test("a slow response with a maximal Retry-After retains a Date-representable deadline", async () => {
  vi.useFakeTimers();
  try {
    const h = await refreshFixture();
    reader.mockImplementationOnce(async () => {
      const retryAfterMs = 8_640_000_000_000_000 - Date.now();
      vi.setSystemTime(Date.now() + 60_000);
      return {kind: "rate_limited", retryAfterMs};
    });
    await h.request();
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const row of await h.list(h.a)) {
      expect(row.githubRefresh.retryAt).toBe(8_640_000_000_000_000);
      expect(new Date(row.githubRefresh.retryAt).getTime()).toBe(row.githubRefresh.retryAt);
    }
  } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
});
