import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import schema from "../convex/schema";
import { afterEach, expect, test, vi } from "vitest";
import { githubTokenPattern } from "../convex/model/githubTokenHttp";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";
import { insertWorkspace, recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const token = "github_pat_" + "11ABCDEFG0aBcDeFgHiJkL_".repeat(3);
const repos = ["acme/api", "acme/web"];

function github(respond: () => Response) {
  const calls: { authorization: string | null; body: { query: string; variables: Record<string, string> } }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
    return respond();
  }));
  return calls;
}

const allowed = (login = "Octo-Cat", id = 42) => () => Response.json({ data: { viewer: { databaseId: id, login },
  r0: { pullRequests: { totalCount: 3 } }, r1: { pullRequests: { totalCount: 0 } } } });

async function fixture(requestedScopes = ["pull_requests:read"]) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/githubToken.ts": () => import("../convex/githubToken"),
  } });
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "test-workspace");
    const userId = (await db.get(workspaceId))!.ownerId;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId, publicId: "owner", role: "owner" });
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "github", provider: "github", accountId: "octo-cat", requestedScopes, scopeIds: repos,
      metadataPolicy: "minimal", state: "reauthorization_required" });
    const otherId = await db.insert("users", {});
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: otherId, publicId: "member", role: "planner" });
    return { workspaceId, userId, connectionId, otherId };
  });
  const args = { workspaceId: ids.workspaceId, publicId: "github", expectedRevision: 1, token };
  const connect = (patch: Partial<typeof args> = {}, subject: string = ids.userId) =>
    t.withIdentity({ subject }).action(anyApi.githubToken.connect, { ...args, ...patch });
  const saved = () => t.run(async ({ db }) => ({ row: (await db.get(ids.connectionId))!,
    secrets: await db.query("integrationSecrets").collect() }));
  return { t, ...ids, connect, saved };
}

test("a token for the consented login that reads every repository is sealed with its GitHub user", async () => {
  const f = await fixture();
  const calls = github(allowed());
  await f.connect({ token: "  " + token + "\n" });
  expect(calls).toHaveLength(1);
  expect(calls[0].authorization).toBe("Bearer " + token);
  expect(calls[0].body.variables).toEqual({ o0: "acme", n0: "api", o1: "acme", n1: "web" });
  expect(calls[0].body.query).not.toContain("statusCheckRollup");
  const { row, secrets } = await f.saved();
  expect(row).toMatchObject({ state: "active", revision: 2, grantedScopes: ["pull_requests:read"], secretRef: secrets[0]._id });
  expect(await openProviderTokens(row, 1, secrets[0])).toEqual({ accessToken: token, githubUser: { id: 42, login: "Octo-Cat" } });
  const everything = await f.t.run(async ({ db }) => JSON.stringify([await db.query("integrationSecrets").collect(),
    await db.query("integrationConnections").collect(), await db.query("activityEvents").collect()]));
  expect(everything).not.toContain(token);
});

test("check status is verified only when the connection asks for it", async () => {
  const f = await fixture(["checks:read", "pull_requests:read"]);
  const calls = github(() => Response.json({ data: { viewer: { databaseId: 42, login: "octo-cat" },
    r0: { pullRequests: { totalCount: 1 }, defaultBranchRef: null }, r1: null },
  errors: [{ type: "FORBIDDEN", path: ["r1", "defaultBranchRef", "target", "statusCheckRollup"], message: "Resource not accessible" }] }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_PERMISSION.*acme\/web.*checks/);
  expect(calls[0].body.query).toContain("statusCheckRollup");
  github(allowed("octo-cat"));
  await f.connect();
  expect((await f.saved()).row).toMatchObject({ state: "active", grantedScopes: ["checks:read", "pull_requests:read"] });
});

test("an unreachable repository, missing pull request access and SSO are reported by name", async () => {
  const f = await fixture();
  github(() => Response.json({ data: { viewer: { databaseId: 42, login: "octo-cat" }, r0: null, r1: null },
    errors: [{ type: "NOT_FOUND", path: ["r1"], message: "Could not resolve to a Repository" }] }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_REPOSITORY.*acme\/web/);
  github(() => Response.json({ data: { viewer: { databaseId: 42, login: "octo-cat" }, r0: { pullRequests: null }, r1: null },
    errors: [{ type: "FORBIDDEN", path: ["r0", "pullRequests"], message: "Resource not accessible by personal access token" }] }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_PERMISSION.*acme\/api.*pull_requests/);
  // An organization that has not approved the token refuses the repository itself.
  github(() => Response.json({ data: { viewer: { databaseId: 42, login: "octo-cat" }, r0: { pullRequests: { totalCount: 1 } }, r1: null },
    errors: [{ type: "FORBIDDEN", path: ["r1"], message: "Resource not accessible by personal access token" }] }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_PERMISSION.*acme\/web.*pull_requests/);
  github(() => new Response("{}", { status: 403, headers: { "x-github-sso": "required; url=https://github.com/orgs/acme/sso" } }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_SSO/);
  github(() => Response.json({ data: null, errors: [{ type: "FORBIDDEN", path: ["r0"],
    message: "Resource protected by organization SAML enforcement." }] }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_SSO/);
  expect((await f.saved()).secrets).toHaveLength(0);
});

test("a token for a different login, a rejected token and an unreadable reply store nothing", async () => {
  const f = await fixture();
  github(allowed("someone-else", 7));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_ACCOUNT_MISMATCH/);
  github(() => new Response("{}", { status: 401 }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_REJECTED/);
  github(() => new Response("unavailable", { status: 502 }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_UNVERIFIED/);
  github(() => Response.json({ data: { viewer: null } }));
  await expect(f.connect()).rejects.toThrow(/GITHUB_TOKEN_UNVERIFIED/);
  const { row, secrets } = await f.saved();
  expect(row).toMatchObject({ state: "reauthorization_required", revision: 1 });
  expect(secrets).toHaveLength(0);
});

test("malformed tokens, stale revisions, signed-out callers and non-owners never reach GitHub", async () => {
  const f = await fixture();
  const calls = github(allowed());
  await expect(f.connect({ token: "gho_" + "a".repeat(36) })).rejects.toThrow(/GITHUB_TOKEN_INVALID/);
  await expect(f.connect({ token: token + " extra" })).rejects.toThrow(/GITHUB_TOKEN_INVALID/);
  await expect(f.connect({ expectedRevision: 7 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(f.connect({}, f.otherId)).rejects.toThrow(/FORBIDDEN/);
  await expect(f.t.action(anyApi.githubToken.connect, { workspaceId: f.workspaceId, publicId: "github",
    expectedRevision: 1, token })).rejects.toThrow(/UNAUTHENTICATED/);
  expect(calls).toHaveLength(0);
  expect((await f.saved()).secrets).toHaveLength(0);
});

test("classic and fine-grained token formats are accepted; OAuth and App tokens are not", () => {
  expect(githubTokenPattern.test("ghp_" + "A1b2C3d4E5".repeat(3) + "f6G7h8")).toBe(true);
  expect(githubTokenPattern.test(token)).toBe(true);
  expect(githubTokenPattern.test("gho_" + "A".repeat(36))).toBe(false);
  expect(githubTokenPattern.test("ghs_" + "A".repeat(36))).toBe(false);
});

test("a sealed token user must match the consented login and cannot carry renewal fields", async () => {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const binding = { _id: "c" as never, workspaceId: "w" as never, userId: "u" as never, provider: "github" as const,
    accountId: "octo-cat", requestedScopes: ["pull_requests:read"], scopeIds: repos, metadataPolicy: "minimal" as const };
  await expect(sealProviderTokens(binding, 1, { accessToken: token, githubUser: { id: 1, login: "other" } }))
    .rejects.toThrow(/PROVIDER_SECRET_UNAVAILABLE/);
  await expect(sealProviderTokens(binding, 1, { accessToken: token, expiresAt: 5, githubUser: { id: 1, login: "octo-cat" } }))
    .rejects.toThrow(/PROVIDER_SECRET_UNAVAILABLE/);
  await expect(sealProviderTokens({ ...binding, provider: "linear" }, 1, { accessToken: token, githubUser: { id: 1, login: "octo-cat" } }))
    .rejects.toThrow(/PROVIDER_SECRET_UNAVAILABLE/);
});
