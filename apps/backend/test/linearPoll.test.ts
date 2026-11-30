import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { defineAssignedIssuesPoll, type ReadAssignedIssues } from "../convex/model/linearAssignedPoll";
import { LinearRenewalRateLimit } from "../convex/model/linearOAuth";
import { openProviderTokens, sealProviderTokens, type ProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

const issue = { id: "issue-1", identifier: "FIX-1", title: "Source title", assignee: { id: "viewer" },
  team: { id: "team" }, state: { name: "Open" }, priority: 1, dueDate: null,
  url: "https://linear.app/fixture/issue/FIX-1", updatedAt: "2028-01-01T00:00:00Z",
  archivedAt: null, completedAt: null, canceledAt: null };

function page(nodes: unknown[], endCursor: string | null = null) {
  return { data: { viewer: { id: "viewer", assignedIssues: { nodes,
    pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } };
}

async function fixture(read: ReadAssignedIssues, expiresAt?: number,
  renew?: (refreshToken: string, accountId: string) => Promise<ProviderTokens>, refreshToken?: string) {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/offlineLinear.ts": async () => ({ poll: defineAssignedIssuesPoll(read, renew) }),
  } });
  const connection = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId, publicId: "connection",
      provider: "linear", accountId: "viewer", requestedScopes: ["read"], scopeIds: ["team", "excluded-team"],
      state: "reauthorization_required" });
    await db.insert("preferences", { ...recordVersion, workspaceId, userId, publicId: "prefs", timezone: "UTC", workHours: [],
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: false, webPush: false, native: false }, importFilters: [
        { provider: "linear", connectionId: id, scopeIds: ["team"], excludedObjectIds: ["excluded"] }] });
    return (await db.get(id))!;
  });
  const address = { workspaceId: connection.workspaceId, connectionId: connection._id };
  const envelope = await sealProviderTokens(connection, 1, { accessToken: "synthetic-access", refreshToken, expiresAt });
  await t.mutation(internal.integrationSecrets.store, { ...address, ...envelope, expectedConnectionRevision: 1,
    expectedSecretRevision: 0, accountId: "viewer", provider: "linear", grantedScopes: ["read"] });
  const poll = (revision: number, teamId = "team", expectedConnectionRevision = 2) =>
    t.action(anyApi.offlineLinear.poll, { ...address, teamId, expectedConnectionRevision, expectedCheckpointRevision: revision });
  const rows = () => t.run(async ({ db }) => ({ tasks: await db.query("tasks").collect(), links: await db.query("externalLinks").collect(),
    checkpoints: await db.query("syncCheckpoints").collect(), versions: await db.query("linearIssueVersions").collect(),
    events: await db.query("activityEvents").collect(), connection: await db.get(connection._id) }));
  return { t, connection, address, poll, rows };
}

test("one request consumes exactly one scoped page and resumes at the saved opaque cursor", async () => {
  const requests: unknown[] = [];
  const h = await fixture(async (request, accessToken) => {
    requests.push([request, accessToken]);
    return { kind: "page", graphPage: request.after === null
      ? page([issue, { ...issue, id: "excluded" }], "Ab+/9==")
      : page([{ ...issue, title: "Updated source", updatedAt: "2028-01-02T00:00:00Z" }]) };
  });
  expect(await h.poll(0)).toEqual({ state: "applied", revision: 1, hasNextPage: true });
  const first = await h.rows();
  expect(first.tasks).toHaveLength(1);
  expect(first.checkpoints[0]).toMatchObject({ revision: 1, cursor: "Ab+/9==" });
  await h.t.run(({ db }) => db.patch(first.tasks[0]!._id, { title: "Owner title", status: "waiting" }));
  await expect(h.poll(0)).rejects.toThrow();
  expect(await h.poll(1)).toEqual({ state: "applied", revision: 2, hasNextPage: false });
  const second = await h.rows();
  expect(second.checkpoints[0]?.revision).toBe(2);
  expect(second.checkpoints[0]?.cursor).toBeUndefined();
  expect(second.tasks).toHaveLength(1);
  expect(second.tasks[0]).toMatchObject({ title: "Owner title", status: "waiting" });
  expect(second.links[0]?.cached?.title).toBe("Updated source");
  expect(requests).toEqual([null, "Ab+/9=="].map(after =>
    [{ accountId: "viewer", teamId: "team", after, first: 50 }, "synthetic-access"]));
});

test("unselected teams, stale connections and a pause block the read", async () => {
  const read = vi.fn<ReadAssignedIssues>();
  const h = await fixture(read);
  for (const team of ["outside-consent", "excluded-team"]) await expect(h.poll(0, team)).rejects.toThrow();
  await expect(h.poll(0, "team", 1)).rejects.toThrow();
  await h.t.run(({ db }) => db.patch(h.address.connectionId, { state: "paused" }));
  await expect(h.poll(0)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  expect((await h.rows()).checkpoints).toEqual([]);
});

test("invalid pages preserve the cursor and mirrors, use the retry budget and stop reads at exhaustion", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const read = vi.fn<ReadAssignedIssues>()
    .mockResolvedValueOnce({ kind: "page", graphPage: page([issue], "saved") })
    .mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 180_000 })
    .mockResolvedValueOnce({ kind: "page", graphPage: { ...page([issue]), errors: [{ message: "private" }] } })
    .mockResolvedValueOnce({ kind: "page", graphPage: page([issue, { ...issue, title: "" }]) })
    .mockResolvedValueOnce({ kind: "page", graphPage: page([], "saved") })
    .mockRejectedValueOnce(new Error("synthetic private failure"));
  const h = await fixture(read);
  await h.poll(0);
  const before = await h.rows();
  for (let revision = 1; revision <= 5; revision++) {
    const now = Date.now();
    await h.poll(revision);
    const state = await h.rows();
    expect(state.tasks).toEqual(before.tasks);
    expect(state.links).toEqual(before.links);
    expect(state.versions).toEqual(before.versions);
    expect(state.events).toEqual(before.events);
    const checkpoint = state.checkpoints[0]!;
    expect(checkpoint).toMatchObject({ revision: revision + 1, cursor: "saved", consecutiveFailures: revision,
      lastError: { code: revision === 1 ? "rate_limited" : "transient" } });
    expect(JSON.stringify(checkpoint)).not.toContain("private");
    expect(await h.poll(revision + 1)).toMatchObject({ state: revision === 5 ? "exhausted" : "deferred" });
    expect(read).toHaveBeenCalledTimes(revision + 1);
    if (revision === 1) expect(checkpoint.retryAt).toBe(checkpoint.lastErrorAt! + 180_000);
    vi.setSystemTime((checkpoint.retryAt ?? now + 86_400_000) + 1);
  }
  await h.poll(6);
  expect(read).toHaveBeenCalledTimes(6);
});

test.each(["page", "unauthorized"] as const)("a competing page wins against a late %s response", async kind => {
  const h = await fixture(async () => {
    await h.t.mutation(internal.linearSync.applyGraphPage, { ...h.address, teamId: "team", expectedConnectionRevision: 2,
      expectedCheckpointRevision: 0, requestCursor: null, graphPage: page([], "winning-cursor") });
    return kind === "page" ? { kind, graphPage: page([issue]) } : { kind };
  });
  await expect(h.poll(0)).rejects.toThrow();
  const state = await h.rows();
  expect(state.checkpoints[0]).toMatchObject({ revision: 1, cursor: "winning-cursor" });
  expect(state.connection?.state).toBe("active");
  expect(state.tasks).toEqual([]);
});

test("an expired token requires reauthorization before reading", async () => {
  const read = vi.fn<ReadAssignedIssues>();
  const h = await fixture(read, 1);
  await h.poll(0);
  expect(read).not.toHaveBeenCalled();
  const state = await h.rows();
  expect(state.connection).toMatchObject({ state: "reauthorization_required", revision: 3 });
  expect(state.checkpoints[0]?.lastError?.code).toBe("unauthorized");
});

test.each(["expired", "rejected"] as const)("%s access rotates once and reads one page using the stored successor", async reason => {
  const attempts: string[] = [];
  const read: ReadAssignedIssues = async (_, access) => {
    attempts.push(access);
    return access === "new-access" ? { kind: "page", graphPage: page([issue]) } : { kind: "unauthorized" };
  };
  const renew = vi.fn(async (refresh: string, account: string) => {
    if (account !== "viewer" || refresh !== "old-refresh") throw Error("unexpected renewal");
    return { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 60_000 };
  });
  const h = await fixture(read, reason === "expired" ? 1 : Date.now() + 600_000, renew, "old-refresh");
  expect(await h.poll(0)).toEqual({ state: "applied", revision: 1, hasNextPage: false });
  expect(attempts).toEqual(reason === "expired" ? ["new-access"] : ["synthetic-access", "new-access"]);
  const state = await h.rows();
  expect(state.connection).toMatchObject({ state: "active", revision: 2 });
  expect(state.tasks).toHaveLength(1);
  const envelope = await h.t.query(internal.integrationSecrets.readSealed, { ...h.address, expectedConnectionRevision: 2 });
  expect(envelope.revision).toBe(2);
  expect(await openProviderTokens(h.connection, 2, envelope)).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
  expect(renew).toHaveBeenCalledTimes(1);
});

test("a rejected successor requires sign-in after a single renewal", async () => {
  const read = vi.fn<ReadAssignedIssues>().mockResolvedValue({ kind: "unauthorized" });
  const renew = vi.fn(async () => ({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 60_000 }));
  const h = await fixture(read, undefined, renew, "old-refresh");
  expect(await h.poll(0)).toMatchObject({ state: "unauthorized" });
  expect(read.mock.calls.map(([, access]) => access)).toEqual(["synthetic-access", "new-access"]);
  expect(renew).toHaveBeenCalledTimes(1);
  expect((await h.rows()).connection?.state).toBe("reauthorization_required");
});

test("a token-endpoint rate limit preserves the renewable credential and applies normal checkpoint backoff", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const read = vi.fn<ReadAssignedIssues>().mockResolvedValue({ kind: "page", graphPage: page([]) });
  const renew = vi.fn()
    .mockRejectedValueOnce(new LinearRenewalRateLimit(180_000))
    .mockImplementation(async () => ({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 60_000 }));
  const h = await fixture(read, 1, renew, "old-refresh");
  expect(await h.poll(0)).toEqual({ state: "rate_limited", revision: 1 });
  const { connection, checkpoints } = await h.rows();
  const retryAt = checkpoints[0]!.lastErrorAt! + 180_000;
  expect(connection).toMatchObject({ state: "active", revision: 2 });
  expect(checkpoints[0]).toMatchObject({ retryAt, consecutiveFailures: 1, lastError: { code: "rate_limited" } });
  expect(await h.poll(1)).toEqual({ state: "deferred", retryAt });
  expect(read).not.toHaveBeenCalled();
  vi.setSystemTime(retryAt);
  expect(await h.poll(1)).toMatchObject({ state: "applied", revision: 2 });
  expect(renew.mock.calls).toEqual([["old-refresh", "viewer"], ["old-refresh", "viewer"]]);
  expect(read.mock.calls.map(([, access]) => access)).toEqual(["new-access"]);
});

test("ambiguous renewal failure requires sign-in and keeps provider diagnostics out of checkpoints", async () => {
  const read = vi.fn<ReadAssignedIssues>();
  const h = await fixture(read, 1, async () => { throw new Error("synthetic private diagnostic"); }, "old-refresh");
  expect(await h.poll(0)).toEqual({ state: "unauthorized", revision: 1 });
  expect(read).not.toHaveBeenCalled();
  const state = await h.rows();
  expect(state.connection?.state).toBe("reauthorization_required");
  expect(state.checkpoints[0]?.lastError).toEqual({ code: "unauthorized" });
  expect(JSON.stringify(state)).not.toMatch(/private diagnostic|old-refresh/);
});

test("an old in-flight 401 cannot invalidate a successor", async () => {
  const h = await fixture(async () => {
    const envelope = await sealProviderTokens(h.connection, 2, { accessToken: "new-access" });
    await h.t.run(async ({ db }) => {
      const current = (await db.query("integrationSecrets").unique())!;
      await db.patch(current._id, { ...envelope, revision: 2 });
    });
    return { kind: "unauthorized" };
  });
  await h.poll(0);
  const state = await h.rows();
  expect(state.connection).toMatchObject({ state: "active", revision: 2 });
  expect(state.checkpoints).toEqual([]);
});

test("a competing checkpoint change during renewal fences the pending page", async () => {
  const read = vi.fn<ReadAssignedIssues>();
  const h = await fixture(read, 1, async () => {
    await h.t.mutation(internal.linearSync.applyGraphPage, { ...h.address, teamId: "team", expectedConnectionRevision: 2,
      expectedCheckpointRevision: 0, requestCursor: null, graphPage: page([], "winner") });
    return { accessToken: "new-access", refreshToken: "new-refresh", expiresAt: Date.now() + 60_000 };
  }, "old-refresh");
  await expect(h.poll(0)).rejects.toThrow("LINEAR_CHECKPOINT_CONFLICT");
  expect(read).not.toHaveBeenCalled();
  expect((await h.rows()).checkpoints[0]).toMatchObject({ cursor: "winner", revision: 1 });
});

test("conflicting source versions roll back earlier changes on that page and count one failed attempt", async () => {
  const h = await fixture(async ({ after }) => ({ kind: "page", graphPage: after === null
    ? page([issue], "next") : page([{ ...issue, id: "another" }, { ...issue, title: "Divergent" }]) }));
  await h.poll(0);
  const before = await h.rows();
  expect(await h.poll(1)).toMatchObject({ state: "transient", revision: 2 });
  const state = await h.rows();
  expect(state.tasks).toEqual(before.tasks);
  expect(state.links).toEqual(before.links);
  expect(state.versions).toEqual(before.versions);
  expect(state.events).toEqual(before.events);
  expect(state.checkpoints[0]).toMatchObject({ cursor: "next", consecutiveFailures: 1, revision: 2 });
});

test("a pause during the read discards the returned page", async () => {
  const h = await fixture(async () => {
    await h.t.run(({ db }) => db.patch(h.address.connectionId, { state: "paused", revision: 3 }));
    return { kind: "page", graphPage: page([issue]) };
  });
  await expect(h.poll(0)).rejects.toThrow();
  const state = await h.rows();
  expect(state.tasks).toEqual([]);
  expect(state.checkpoints).toEqual([]);
});

test("an envelope bound to another account cannot authorize a read", async () => {
  const read = vi.fn<ReadAssignedIssues>();
  const h = await fixture(read);
  await h.t.run(({ db }) => db.patch(h.address.connectionId, { accountId: "other-viewer" }));
  await expect(h.poll(0)).rejects.toThrow("PROVIDER_SECRET_UNAVAILABLE");
  expect(read).not.toHaveBeenCalled();
  expect((await h.rows()).checkpoints).toEqual([]);
});

test("even an empty terminal page must belong to the selected account", async () => {
  const response = page([]);
  response.data.viewer.id = "different";
  const h = await fixture(async () => ({ kind: "page", graphPage: response }));
  expect(await h.poll(0)).toMatchObject({ state: "transient", revision: 1 });
  const state = await h.rows();
  expect(state.checkpoints[0]?.lastSuccessAt).toBeUndefined();
  expect(state.connection?.state).toBe("active");
});
