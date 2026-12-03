import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { afterEach, expect, test, vi } from "vitest";
import { openProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const token = "github_pat_" + "11ABCDEFG0aBcDeFgHiJkL_".repeat(3);
const operationId = "5b0f3c1e-8a52-4a0b-9d0e-3f1a7c2b4d6e";
type Repo = { nameWithOwner: string; isArchived?: boolean; pullRequests?: { totalCount: number } | null };
const repo = (nameWithOwner: string, extra: Partial<Repo> = {}): Repo => ({ nameWithOwner, isArchived: false, pullRequests: { totalCount: 1 }, ...extra });

/** Answers the account query with `repos`, and each permission check with every repository readable; check status is readable unless `checks` is false. */
function github(options: { login?: string; id?: number; repos: Repo[]; total?: number; checks?: boolean; account?: () => Response }) {
  const calls: { authorization: string | null; query: string; variables?: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables?: Record<string, string> };
    calls.push({ authorization: new Headers(init.headers).get("authorization"), ...body });
    const viewer = { databaseId: options.id ?? 42, login: options.login ?? "Octo-Cat" };
    if (body.query.includes("KlaxonGithubAccount")) {
      return options.account?.() ?? Response.json({ data: { viewer: { ...viewer,
        repositories: { totalCount: options.total ?? options.repos.length, nodes: options.repos } } } });
    }
    const count = Object.keys(body.variables ?? {}).length / 2;
    if (body.query.includes("statusCheckRollup") && options.checks === false) {
      return Response.json({ data: { viewer }, errors: [{ type: "FORBIDDEN", path: ["r0", "defaultBranchRef"] }] });
    }
    return Response.json({ data: { viewer, ...Object.fromEntries(Array.from({ length: count }, (_, index) =>
      ["r" + index, { pullRequests: { totalCount: 1 } }])) } });
  }));
  return calls;
}

async function fixture() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/_generated/api.ts": () => import("../convex/_generated/api"),
    "../convex/githubToken.ts": () => import("../convex/githubToken"),
    "../convex/connections.ts": () => import("../convex/connections"),
  } });
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "test-workspace");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    const otherId = await db.insert("users", {});
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: otherId, publicId: "member", role: "planner" });
    return { workspaceId, userId, otherId };
  });
  const args = { workspaceId: ids.workspaceId, operationId, token };
  const setup = (patch: Partial<typeof args> = {}, subject: string = ids.userId) =>
    t.withIdentity({ subject }).action(anyApi.githubToken.setup, { ...args, ...patch });
  const saved = () => t.run(async ({ db }) => ({ rows: await db.query("integrationConnections").collect(),
    secrets: await db.query("integrationSecrets").collect() }));
  return { t, ...ids, setup, saved };
}

test("a pasted token finds the GitHub login and readable repositories, records the consent and connects", async () => {
  const f = await fixture();
  const calls = github({ repos: [repo("acme/web"), repo("acme/old", { isArchived: true }), repo("acme/locked", { pullRequests: null }),
    repo("Octo-Cat/notes"), repo("acme/web")] });
  const result = await f.setup({ token: "  " + token + "\n" });
  // One request to find the account, one to learn whether check status is readable, one to prove the saved selection.
  expect(calls.map(call => call.query.includes("KlaxonGithubAccount"))).toEqual([true, false, false]);
  expect(calls.every(call => call.authorization === "Bearer " + token)).toBe(true);
  expect(calls[0].query).toContain("orderBy: { field: PUSHED_AT, direction: DESC }");
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(1);
  // Archived, unreadable and repeated repositories are left out.
  expect(rows[0]).toMatchObject({ provider: "github", accountId: "Octo-Cat", scopeIds: ["Octo-Cat/notes", "acme/web"],
    requestedScopes: ["checks:read", "pull_requests:read"], grantedScopes: ["checks:read", "pull_requests:read"],
    metadataPolicy: "minimal", state: "active", userId: f.userId });
  expect(result).toEqual({ publicId: rows[0].publicId, repositories: 2, moreRepositories: false, checks: true, created: true });
  expect(secrets).toHaveLength(1);
  expect(await openProviderTokens(rows[0], 1, secrets[0])).toEqual({ accessToken: token, githubUser: { id: 42, login: "Octo-Cat" } });
  const everything = await f.t.run(async ({ db }) => JSON.stringify([await db.query("integrationSecrets").collect(),
    await db.query("integrationConnections").collect(), await db.query("activityEvents").collect()]));
  expect(everything).not.toContain(token);
});

test("a token that cannot read check status connects for pull requests alone", async () => {
  const f = await fixture();
  github({ repos: [repo("acme/web")], checks: false });
  expect(await f.setup()).toMatchObject({ repositories: 1, checks: false, created: true });
  expect((await f.saved()).rows[0]).toMatchObject({ requestedScopes: ["pull_requests:read"], grantedScopes: ["pull_requests:read"], state: "active" });
});

test("a token for a login that is already connected replaces its credential and keeps the saved repositories", async () => {
  const f = await fixture();
  await f.t.run(({ db }) => db.insert("integrationConnections", { ...recordVersion, workspaceId: f.workspaceId, userId: f.userId,
    publicId: "github", provider: "github", accountId: "octo-cat", requestedScopes: ["pull_requests:read"], scopeIds: ["acme/api"],
    metadataPolicy: "minimal", state: "reauthorization_required" }));
  const calls = github({ repos: [repo("acme/web"), repo("acme/api")] });
  expect(await f.setup()).toEqual({ publicId: "github", repositories: 1, moreRepositories: false, checks: false, created: false });
  // The saved selection, not the fresh discovery, is what the token is checked against.
  expect(calls).toHaveLength(2);
  expect(calls[1].variables).toEqual({ o0: "acme", n0: "api" });
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: "active", scopeIds: ["acme/api"] });
  expect(secrets).toHaveLength(1);
});

test("more than 64 readable repositories keeps the 64 most recently pushed", async () => {
  const f = await fixture();
  github({ repos: Array.from({ length: 70 }, (_, index) => repo("acme/r" + String(index).padStart(2, "0"))), total: 140 });
  expect(await f.setup()).toMatchObject({ repositories: 64, moreRepositories: true, created: true });
  const { rows } = await f.saved();
  expect(rows[0].scopeIds).toHaveLength(64);
  expect(rows[0].scopeIds).toContain("acme/r00");
  expect(rows[0].scopeIds).not.toContain("acme/r64");
});

test("a refused token, single sign-on, no readable repository and an unreadable reply save nothing", async () => {
  const f = await fixture();
  github({ repos: [], account: () => new Response("{}", { status: 401 }) });
  await expect(f.setup()).rejects.toThrow(/GITHUB_TOKEN_REJECTED/);
  github({ repos: [], account: () => new Response("{}", { status: 403, headers: { "x-github-sso": "required; url=https://github.com/orgs/acme/sso" } }) });
  await expect(f.setup()).rejects.toThrow(/GITHUB_TOKEN_SSO/);
  github({ repos: [repo("acme/old", { isArchived: true }), repo("acme/locked", { pullRequests: null })] });
  await expect(f.setup()).rejects.toThrow(/GITHUB_TOKEN_NO_REPOSITORIES/);
  github({ repos: [], account: () => new Response("unavailable", { status: 503 }) });
  await expect(f.setup()).rejects.toThrow(/GITHUB_TOKEN_UNVERIFIED/);
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(0);
  expect(secrets).toHaveLength(0);
});

test("malformed tokens, signed-out callers and members who cannot manage never reach GitHub, and a paused connection is refused", async () => {
  const f = await fixture();
  const calls = github({ repos: [repo("acme/web")] });
  await expect(f.setup({ token: "gho_" + "A".repeat(36) })).rejects.toThrow(/GITHUB_TOKEN_INVALID/);
  await expect(f.t.action(anyApi.githubToken.setup, { workspaceId: f.workspaceId, operationId, token })).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(f.setup({}, f.otherId)).rejects.toThrow(/FORBIDDEN/);
  expect(calls).toHaveLength(0);
  await f.t.run(({ db }) => db.insert("integrationConnections", { ...recordVersion, workspaceId: f.workspaceId, userId: f.userId,
    publicId: "github", provider: "github", accountId: "octo-cat", requestedScopes: ["pull_requests:read"], scopeIds: ["acme/api"],
    metadataPolicy: "minimal", state: "paused" }));
  await expect(f.setup()).rejects.toThrow(/GITHUB_TOKEN_PAUSED/);
  expect((await f.saved()).secrets).toHaveLength(0);
});
