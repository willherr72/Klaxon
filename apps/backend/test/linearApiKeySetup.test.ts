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

const apiKey = "lin_api_" + "a1B2c3D4e5".repeat(4);
const operationId = "5b0f3c1e-8a52-4a0b-9d0e-3f1a7c2b4d6e";

function linear(respond: () => Response) {
  const calls: { authorization: string | null; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ authorization: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return respond();
  }));
  return calls;
}

const account = (id: string, teams: string[]) => () =>
  Response.json({ data: { viewer: { id, teams: { nodes: teams.map(team => ({ id: team })) } } } });

async function fixture() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/_generated/api.ts": () => import("../convex/_generated/api"),
    "../convex/linearApiKey.ts": () => import("../convex/linearApiKey"),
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
  const args = { workspaceId: ids.workspaceId, operationId, apiKey };
  const setup = (patch: Partial<typeof args> = {}, subject: string = ids.userId) =>
    t.withIdentity({ subject }).action(anyApi.linearApiKey.setup, { ...args, ...patch });
  const saved = () => t.run(async ({ db }) => ({ rows: await db.query("integrationConnections").collect(),
    secrets: await db.query("integrationSecrets").collect() }));
  return { t, ...ids, setup, saved };
}

test("a pasted key finds the Linear account and its teams, records the consent and connects", async () => {
  const f = await fixture();
  const calls = linear(account("viewer-1", ["team-b", "team-a"]));
  const result = await f.setup({ apiKey: "  " + apiKey + "\n" });
  expect(calls).toHaveLength(1);
  expect(calls[0].authorization).toBe(apiKey);
  expect(calls[0].body).toContain("viewer { id teams(first: 65) { nodes { id name } } }");
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ provider: "linear", accountId: "viewer-1", scopeIds: ["team-a", "team-b"],
    requestedScopes: ["read"], grantedScopes: ["read"], metadataPolicy: "minimal", state: "active", userId: f.userId });
  expect(result).toEqual({ publicId: rows[0].publicId, teams: 2, moreTeams: false, created: true });
  expect(secrets).toHaveLength(1);
  expect(await openProviderTokens(rows[0], 1, secrets[0])).toEqual({ accessToken: apiKey });
  const everything = await f.t.run(async ({ db }) => JSON.stringify([await db.query("integrationSecrets").collect(),
    await db.query("integrationConnections").collect(), await db.query("activityEvents").collect()]));
  expect(everything).not.toContain(apiKey);
});

test("a key for an account that is already connected replaces its credential instead of adding a connection", async () => {
  const f = await fixture();
  linear(account("viewer-1", ["team-a"]));
  const first = await f.setup();
  // A later key, even one that now sees another team, keeps the consented teams.
  linear(account("viewer-1", ["team-a", "team-z"]));
  const second = await f.setup({ operationId: "0c3e9a7d-1f4b-4c8e-a2d6-9b5f7e1c3a80" });
  expect(second).toEqual({ publicId: first.publicId, teams: 1, moreTeams: false, created: false });
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: "active", scopeIds: ["team-a"] });
  expect(secrets).toHaveLength(1);
  expect(secrets[0].revision).toBe(2);
});

test("a connection awaiting sign-in for that account is the one a pasted key completes", async () => {
  const f = await fixture();
  await f.t.run(({ db }) => db.insert("integrationConnections", { ...recordVersion, workspaceId: f.workspaceId, userId: f.userId,
    publicId: "linear", provider: "linear", accountId: "viewer-1", requestedScopes: ["read"], scopeIds: ["team-q"],
    metadataPolicy: "minimal", state: "reauthorization_required" }));
  linear(account("viewer-1", ["team-a"]));
  // It was consented by hand and never had a key, so this is its first connection.
  expect(await f.setup()).toEqual({ publicId: "linear", teams: 1, moreTeams: false, created: true });
  const { rows } = await f.saved();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: "active", scopeIds: ["team-q"] });
});

test("a paused connection is not reopened by a key, and more than 64 teams keeps the first 64", async () => {
  const f = await fixture();
  const paused = await f.t.run(({ db }) => db.insert("integrationConnections", { ...recordVersion, workspaceId: f.workspaceId,
    userId: f.userId, publicId: "linear", provider: "linear", accountId: "viewer-1", requestedScopes: ["read"], scopeIds: ["team-q"],
    metadataPolicy: "minimal", state: "paused" }));
  linear(account("viewer-1", ["team-a"]));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_PAUSED/);
  expect((await f.saved()).secrets).toHaveLength(0);
  await f.t.run(({ db }) => db.delete(paused));
  linear(account("viewer-2", Array.from({ length: 65 }, (_, index) => "team-" + String(index).padStart(2, "0"))));
  expect(await f.setup()).toMatchObject({ teams: 64, moreTeams: true, created: true });
});

test("a refused key, an account without teams and an unreadable reply save nothing", async () => {
  const f = await fixture();
  linear(() => new Response("{}", { status: 401 }));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_REJECTED/);
  linear(() => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 }));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_REJECTED/);
  linear(account("viewer-1", []));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_NO_TEAMS/);
  linear(() => new Response("unavailable", { status: 503 }));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_UNVERIFIED/);
  linear(() => Response.json({ data: { viewer: { id: "viewer-1", teams: { nodes: [{ id: "team a" }] } } } }));
  await expect(f.setup()).rejects.toThrow(/LINEAR_API_KEY_UNVERIFIED/);
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(0);
  expect(secrets).toHaveLength(0);
});

test("malformed keys, signed-out callers and members who cannot manage never reach Linear", async () => {
  const f = await fixture();
  const calls = linear(account("viewer-1", ["team-a"]));
  await expect(f.setup({ apiKey: "lin_oauth_" + "a".repeat(40) })).rejects.toThrow(/LINEAR_API_KEY_INVALID/);
  await expect(f.setup({ operationId: "not-a-uuid" })).rejects.toThrow(/Operation ID must be a UUID/);
  await expect(f.t.action(anyApi.linearApiKey.setup, { workspaceId: f.workspaceId, operationId, apiKey })).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(f.setup({}, f.otherId)).rejects.toThrow(/FORBIDDEN/);
  expect(calls).toHaveLength(0);
  const { rows, secrets } = await f.saved();
  expect(rows).toHaveLength(0);
  expect(secrets).toHaveLength(0);
});

const named = (id: string, teams: { id: string; name?: unknown }[]) => () =>
  Response.json({ data: { viewer: { id, teams: { nodes: teams } } } });

async function teamList(f: Awaited<ReturnType<typeof fixture>>, publicId: string) {
  const rows: { teamId: string; name?: string }[] = await f.t.withIdentity({ subject: f.userId })
    .query(anyApi.connections.linearTeams, { workspaceId: f.workspaceId, publicId });
  return rows.map(({ teamId, name }) => ({ teamId, ...(name !== undefined && { name }) }));
}

test("setup stores each team's name and the team list returns it", async () => {
  const f = await fixture();
  linear(named("viewer-1", [{ id: "team-b", name: "Platform" }, { id: "team-a", name: "Design" }]));
  const { publicId } = await f.setup();
  expect((await f.saved()).rows[0].linearTeamNames).toEqual({ "team-a": "Design", "team-b": "Platform" });
  expect(await teamList(f, publicId)).toEqual([{ teamId: "team-a", name: "Design" }, { teamId: "team-b", name: "Platform" }]);
});

test("a connection without stored names lists its teams by ID alone", async () => {
  const f = await fixture();
  linear(account("viewer-1", ["team-a", "team-b"]));
  const { publicId } = await f.setup();
  expect((await f.saved()).rows[0]).not.toHaveProperty("linearTeamNames");
  const teams = await teamList(f, publicId);
  expect(teams).toEqual([{ teamId: "team-a" }, { teamId: "team-b" }]);
  expect(teams[0]).not.toHaveProperty("name");
});

test("team names are trimmed, bounded and dropped when blank or malformed", async () => {
  const f = await fixture();
  linear(named("viewer-1", [{ id: "team-a", name: "  Core\n\tPlatform  " }, { id: "team-b", name: "x".repeat(500) },
    { id: "team-c", name: "   " }, { id: "team-d", name: 7 }, { id: "team-e" }]));
  const { publicId } = await f.setup();
  const names = (await f.saved()).rows[0].linearTeamNames!;
  expect(names).toEqual({ "team-a": "Core Platform", "team-b": "x".repeat(120) });
  expect(await teamList(f, publicId)).toEqual([{ teamId: "team-a", name: "Core Platform" }, { teamId: "team-b", name: "x".repeat(120) },
    { teamId: "team-c" }, { teamId: "team-d" }, { teamId: "team-e" }]);
});

test("names are kept for at most the 64 teams a connection holds", async () => {
  const f = await fixture();
  linear(named("viewer-1", Array.from({ length: 65 }, (_, index) => {
    const id = "team-" + String(index).padStart(2, "0");
    return { id, name: "Team " + id };
  })));
  await f.setup();
  const { scopeIds, linearTeamNames } = (await f.saved()).rows[0];
  expect(Object.keys(linearTeamNames!).sort()).toEqual(scopeIds);
  expect(scopeIds).toHaveLength(64);
});

test("running setup again takes a renamed team's new name and keeps names only for consented teams", async () => {
  const f = await fixture();
  linear(named("viewer-1", [{ id: "team-a", name: "Design" }, { id: "team-b", name: "Platform" }]));
  const { publicId } = await f.setup();
  // The second key sees a renamed team, a new unconsented one, and no longer lists team-b.
  linear(named("viewer-1", [{ id: "team-a", name: "Product Design" }, { id: "team-z", name: "Zeta" }]));
  await f.setup({ operationId: "0c3e9a7d-1f4b-4c8e-a2d6-9b5f7e1c3a80" });
  const { rows } = await f.saved();
  expect(rows).toHaveLength(1);
  expect(rows[0].linearTeamNames).toEqual({ "team-a": "Product Design", "team-b": "Platform" });
  expect(await teamList(f, publicId)).toEqual([{ teamId: "team-a", name: "Product Design" }, { teamId: "team-b", name: "Platform" }]);
});
