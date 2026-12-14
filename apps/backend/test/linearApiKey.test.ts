import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { afterEach, expect, test, vi } from "vitest";
import { linearAuthorizationHeader } from "../convex/model/linearApiKeyHttp";
import { openProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const apiKey = "lin_api_" + "a1B2c3D4e5".repeat(4);

function linear(respond: () => Response) {
  const calls: { authorization: string | null; body: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ authorization: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return respond();
  }));
  return calls;
}

const viewer = (id: string) => () => Response.json({ data: { viewer: { id } } });

async function fixture(state: "reauthorization_required" | "active" = "reauthorization_required") {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/linearApiKey.ts": () => import("../convex/linearApiKey"),
  } });
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "test-workspace");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "linear", provider: "linear", accountId: "viewer-1", requestedScopes: ["read"], scopeIds: ["team-a"],
      metadataPolicy: "minimal", state });
    const otherId = await db.insert("users", {});
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: otherId, publicId: "member", role: "planner" });
    return { workspaceId, userId, connectionId, otherId };
  });
  const args = { workspaceId: ids.workspaceId, publicId: "linear", expectedRevision: 1, apiKey };
  const connect = (patch: Partial<typeof args> = {}, subject: string = ids.userId) =>
    t.withIdentity({ subject }).action(anyApi.linearApiKey.connect, { ...args, ...patch });
  const saved = () => t.run(async ({ db }) => ({ row: (await db.get(ids.connectionId))!,
    secrets: await db.query("integrationSecrets").collect() }));
  return { t, ...ids, connect, saved };
}

test("a personal API key for the consented viewer is sealed and activates the connection", async () => {
  const f = await fixture();
  const calls = linear(viewer("viewer-1"));
  await f.connect({ apiKey: "  " + apiKey + "\n" });
  // Linear authenticates personal keys bare, not as Bearer credentials.
  expect(calls).toHaveLength(1);
  expect(calls[0].authorization).toBe(apiKey);
  expect(calls[0].body).toContain("viewer { id teams(first: 65) { nodes { id name } } }");
  const { row, secrets } = await f.saved();
  expect(row).toMatchObject({ state: "active", revision: 2, grantedScopes: ["read"], secretRef: secrets[0]._id });
  expect(secrets).toHaveLength(1);
  expect(await openProviderTokens(row, 1, secrets[0])).toEqual({ accessToken: apiKey });
  const everything = await f.t.run(async ({ db }) => JSON.stringify([await db.query("integrationSecrets").collect(),
    await db.query("integrationConnections").collect(), await db.query("activityEvents").collect()]));
  expect(everything).not.toContain(apiKey);
});

test("a key can replace an existing credential, which stops the previous automatic schedules", async () => {
  const f = await fixture();
  linear(viewer("viewer-1"));
  await f.connect();
  await f.connect({ expectedRevision: 2 });
  const { row, secrets } = await f.saved();
  expect(row).toMatchObject({ state: "active", revision: 3 });
  expect(secrets).toHaveLength(1);
  expect(secrets[0].revision).toBe(2);
});

test("a key for a different Linear account is refused without storing anything", async () => {
  const f = await fixture();
  linear(viewer("someone-else"));
  await expect(f.connect()).rejects.toThrow(/LINEAR_API_KEY_ACCOUNT_MISMATCH/);
  const { row, secrets } = await f.saved();
  expect(row).toMatchObject({ state: "reauthorization_required", revision: 1 });
  expect(secrets).toHaveLength(0);
});

test("Linear's rejection and an unreadable reply are reported separately", async () => {
  const f = await fixture();
  linear(() => new Response("{}", { status: 401 }));
  await expect(f.connect()).rejects.toThrow(/LINEAR_API_KEY_REJECTED/);
  linear(() => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 }));
  await expect(f.connect()).rejects.toThrow(/LINEAR_API_KEY_REJECTED/);
  linear(() => new Response("unavailable", { status: 503 }));
  await expect(f.connect()).rejects.toThrow(/LINEAR_API_KEY_UNVERIFIED/);
  expect((await f.saved()).secrets).toHaveLength(0);
});

test("malformed keys, stale revisions, signed-out callers and non-owners never reach Linear", async () => {
  const f = await fixture();
  const calls = linear(viewer("viewer-1"));
  await expect(f.connect({ apiKey: "lin_oauth_" + "a".repeat(40) })).rejects.toThrow(/LINEAR_API_KEY_INVALID/);
  await expect(f.connect({ apiKey: apiKey + " extra" })).rejects.toThrow(/LINEAR_API_KEY_INVALID/);
  await expect(f.connect({ expectedRevision: 7 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(f.connect({}, f.otherId)).rejects.toThrow(/FORBIDDEN/);
  await expect(f.t.action(anyApi.linearApiKey.connect, { workspaceId: f.workspaceId, publicId: "linear",
    expectedRevision: 1, apiKey })).rejects.toThrow(/UNAUTHENTICATED/);
  expect(calls).toHaveLength(0);
  expect((await f.saved()).secrets).toHaveLength(0);
});

test("only Linear personal keys are sent without the Bearer scheme", () => {
  expect(linearAuthorizationHeader(apiKey)).toBe(apiKey);
  expect(linearAuthorizationHeader("lin_oauth_synthetic")).toBe("Bearer lin_oauth_synthetic");
  expect(linearAuthorizationHeader("synthetic-access")).toBe("Bearer synthetic-access");
});

test("connecting by key learns the consented teams' names, and a reply without teams still connects", async () => {
  const f = await fixture();
  linear(() => Response.json({ data: { viewer: { id: "viewer-1", teams: { nodes: [
    { id: "team-a", name: " Design " }, { id: "team-other", name: "Not consented" }] } } } }));
  await f.connect();
  expect((await f.saved()).row.linearTeamNames).toEqual({ "team-a": "Design" });
  // A later check that lists no teams keeps the name already known.
  linear(viewer("viewer-1"));
  await f.connect({ expectedRevision: 2 });
  expect((await f.saved()).row).toMatchObject({ state: "active", linearTeamNames: { "team-a": "Design" } });
});
