import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { defineAssignedIssuesPoll, type ReadAssignedIssues } from "../convex/model/linearAssignedPoll";
import { klaxonStatusForLinear, linearStateFor, pushLinearStatus, type LinearState } from "../convex/model/linearStatus";
import { openProviderTokens, sealProviderTokens } from "../convex/model/providerTokens";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const apiKey = "lin_api_" + "a1B2c3D4e5".repeat(4);
// The workflow of a real team shape: Blocked and In Review are custom started states.
const states: LinearState[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
  { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
  { id: "s-progress", name: "In Progress", type: "started", position: 2 },
  { id: "s-blocked", name: "Blocked", type: "started", position: 3 },
  { id: "s-review", name: "In Review", type: "started", position: 4 },
  { id: "s-done", name: "Done", type: "completed", position: 5 },
  { id: "s-canceled", name: "Canceled", type: "canceled", position: 6 },
  { id: "s-duplicate", name: "Duplicate", type: "duplicate", position: 7 },
];
const byName = (name: string) => states.find(state => state.name === name)!;

test("each Klaxon status picks a workflow state that maps back to it", () => {
  expect(linearStateFor("ready", states)?.name).toBe("Todo");
  expect(linearStateFor("in_progress", states)?.name).toBe("In Progress");
  expect(linearStateFor("waiting", states)?.name).toBe("Blocked");
  expect(linearStateFor("done", states)?.name).toBe("Done");
  for (const status of ["ready", "in_progress", "waiting", "done"] as const) {
    expect(klaxonStatusForLinear(linearStateFor(status, states)!)).toBe(status);
  }
  expect(klaxonStatusForLinear(byName("In Review"))).toBe("in_progress");
  expect(klaxonStatusForLinear(byName("Backlog"))).toBe("ready");
  expect(klaxonStatusForLinear(byName("Canceled"))).toBeUndefined();
  expect(klaxonStatusForLinear(byName("Duplicate"))).toBeUndefined();
  expect(linearStateFor("waiting", states.filter(state => state.name !== "Blocked"))).toBeUndefined();
});

type Reply = { body?: unknown; status?: number };
function linear(replies: Reply[]) {
  const calls: { authorization: string | null; body: { query: string; variables: Record<string, string> } }[] = [];
  const send = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected Linear request");
    return Response.json(reply.body ?? {}, { status: reply.status ?? 200 });
  });
  return { send: send as unknown as typeof fetch, calls };
}
const issueStates = (current: string, id = "issue-1") => ({ body: { data: { issue: { id, state: byName(current),
  team: { states: { nodes: states } } } } } });
const updated = (name: string, updatedAt: string, id = "issue-1") => ({ body: { data: { issueUpdate: { success: true,
  issue: { id, updatedAt, state: byName(name) } } } } });

test("a push leaves a state that already means the status, and moves the issue otherwise", async () => {
  const review = linear([issueStates("In Review")]);
  expect(await pushLinearStatus(review.send, apiKey, "issue-1", "in_progress")).toEqual({ kind: "unchanged", state: "In Review" });
  const done = linear([issueStates("In Review"), updated("Done", "2028-01-03T00:00:00.000Z")]);
  expect(await pushLinearStatus(done.send, apiKey, "issue-1", "done"))
    .toEqual({ kind: "updated", state: "Done", sourceUpdatedAt: Date.parse("2028-01-03T00:00:00.000Z") });
  // Personal API keys go bare, and the write names exactly the chosen state.
  expect(done.calls[1]).toMatchObject({ authorization: apiKey, body: { variables: { id: "issue-1", stateId: "s-done" } } });
  const noBlocked = linear([{ body: { data: { issue: { id: "issue-1", state: byName("Todo"),
    team: { states: { nodes: states.filter(state => state.name !== "Blocked") } } } } } }]);
  expect(await pushLinearStatus(noBlocked.send, apiKey, "issue-1", "waiting")).toEqual({ kind: "no_state" });
  const forbidden = linear([issueStates("Todo"), { body: { errors: [{ message: "x", extensions: { code: "FORBIDDEN" } }] } }]);
  expect(await pushLinearStatus(forbidden.send, apiKey, "issue-1", "done")).toEqual({ kind: "forbidden" });
  const missing = linear([{ body: { data: { issue: null } } }]);
  expect(await pushLinearStatus(missing.send, apiKey, "issue-1", "done")).toEqual({ kind: "not_found" });
  const down = linear([{ status: 502 }]);
  expect(await pushLinearStatus(down.send, apiKey, "issue-1", "done")).toEqual({ kind: "transient" });
});

const node = (state: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({ id: "issue-1", identifier: "ERD-1",
  title: "Source title", assignee: { id: "viewer" }, team: { id: "team" }, state: { name: state, type: byName(state).type },
  priority: 1, dueDate: null, url: "https://linear.app/fixture/issue/ERD-1", updatedAt, archivedAt: null, completedAt: null,
  canceledAt: null, ...extra });
const page = (nodes: unknown[]) => ({ data: { viewer: { id: "viewer", assignedIssues: { nodes,
  pageInfo: { hasNextPage: false, endCursor: null } } } } });

async function fixture(options: { scopes?: string[]; sync?: boolean } = {}) {
  const scopes = options.scopes ?? ["read", "write"];
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const pages: unknown[] = [];
  const read: ReadAssignedIssues = async () => ({ kind: "page", graphPage: pages.shift() });
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSecrets.ts": () => import("../convex/integrationSecrets"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/linearStatusSync.ts": () => import("../convex/linearStatusSync"),
    "../convex/linearApiKey.ts": () => import("../convex/linearApiKey"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/activity.ts": () => import("../convex/activity"),
    "../convex/offlineLinear.ts": async () => ({ poll: defineAssignedIssuesPoll(read) }),
  } });
  const connection = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId, publicId: "connection",
      provider: "linear", accountId: "viewer", requestedScopes: scopes, scopeIds: ["team"], state: "reauthorization_required",
      ...(options.sync !== false && { linearStatusSync: true as const }) });
    return (await db.get(id))!;
  });
  const address = { workspaceId: connection.workspaceId, connectionId: connection._id };
  const envelope = await sealProviderTokens(connection, 1, { accessToken: apiKey });
  await t.mutation(internal.integrationSecrets.store, { ...address, ...envelope, expectedConnectionRevision: 1,
    expectedSecretRevision: 0, accountId: "viewer", provider: "linear", grantedScopes: scopes });
  let checkpoint = 0;
  const poll = async (...nodes: unknown[]) => {
    pages.push(page(nodes));
    const result = await t.action(anyApi.offlineLinear.poll, { ...address, teamId: "team", expectedConnectionRevision: 2,
      expectedCheckpointRevision: checkpoint });
    expect(result).toMatchObject({ state: "applied" });
    checkpoint++;
  };
  const owner = t.withIdentity({ subject: connection.userId });
  const task = () => t.run(async ({ db }) => (await db.query("tasks").collect())[0]!);
  const setStatus = async (status: string) => {
    const current = await task();
    await owner.mutation(anyApi.tasks.apply, { workspaceId: connection.workspaceId, operationId: crypto.randomUUID(),
      command: { kind: "task.update", publicId: current.publicId, expectedRevision: current.revision, patch: { status } } });
  };
  const rows = () => t.run(async ({ db }) => ({ pushes: await db.query("linearStatusPushes").collect(),
    events: (await db.query("activityEvents").collect()).map(event => event.action),
    connection: (await db.get(connection._id))! }));
  return { t, connection, poll, owner, task, setStatus, rows };
}

test("Klaxon and Linear keep status in step both ways without echoing each other's changes", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  expect((await h.task()).status).toBe("inbox");

  const { send, calls } = linear([issueStates("Todo"), updated("In Progress", "2028-01-02T00:00:00.000Z")]);
  vi.stubGlobal("fetch", send);
  await h.setStatus("in_progress");
  expect((await h.rows()).pushes).toMatchObject([{ state: "pending" }]);
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const pushed = await h.rows();
  expect(pushed.pushes).toMatchObject([{ state: "done", outcome: "updated", linearState: "In Progress",
    pushedSourceUpdatedAt: Date.parse("2028-01-02T00:00:00.000Z") }]);
  expect(pushed.events).toContain("linear.status_updated");
  expect(calls.map(call => call.body.variables)).toEqual([{ id: "issue-1" }, { id: "issue-1", stateId: "s-progress" }]);

  // Klaxon's own write comes back from Linear and changes nothing.
  await h.poll(node("In Progress", "2028-01-02T00:00:00.000Z"));
  expect((await h.task()).status).toBe("in_progress");

  // Changes made in Linear move the task, and are not sent back.
  await h.poll(node("Blocked", "2028-01-03T00:00:00.000Z"));
  expect((await h.task()).status).toBe("waiting");
  await h.poll(node("In Review", "2028-01-04T00:00:00.000Z"));
  expect((await h.task()).status).toBe("in_progress");
  await h.poll(node("Done", "2028-01-05T00:00:00.000Z", { completedAt: "2028-01-05T00:00:00.000Z" }));
  expect((await h.task()).status).toBe("done");
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(calls).toHaveLength(2);
  const after = await h.rows();
  expect(after.events.filter(action => action === "linear.task_status")).toHaveLength(3);
  expect(after.pushes).toMatchObject([{ state: "done" }]);
});

test("archive, restore and their inverses never push a local status over a newer Linear state", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  const { send, calls } = linear([]);
  vi.stubGlobal("fetch", send);
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  await h.poll(node("Blocked", "2028-01-02T00:00:00.000Z"));
  const { publicId, revision } = await h.task();
  const workspaceId = h.connection.workspaceId;
  const apply = (kind: "task.archive" | "task.restore", expectedRevision: number) =>
    h.owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command: { kind, publicId, expectedRevision } });
  const undo = (receipt: { activityEventId: string; revision: number }) => h.owner.mutation(anyApi.activity.undo,
    { workspaceId, operationId: crypto.randomUUID(), eventId: receipt.activityEventId, expectedRevision: receipt.revision });

  const archived = await apply("task.archive", revision);
  await h.poll(node("In Progress", "2028-01-03T00:00:00.000Z"));
  expect(await h.task()).toMatchObject({ status: "archived", archivedFromStatus: "waiting" });
  const reversed = await undo(archived);
  expect((await h.task()).status).toBe("waiting");
  const again = await apply("task.archive", reversed.revision);
  const restored = await apply("task.restore", again.revision);
  expect((await h.task()).status).toBe("waiting");
  await undo(restored);
  expect((await h.task()).status).toBe("archived");
  expect((await h.rows()).pushes).toEqual([]);
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(calls).toEqual([]);
});

test("receiving a completion from Linear does not count the sync day as a local Backlog completion", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  expect((await h.task()).status).toBe("inbox");
  await h.poll(node("Done", "2028-01-02T00:00:00.000Z", { completedAt: "2028-01-02T00:00:00.000Z" }));
  const task = await h.task();
  expect(task.status).toBe("done");
  expect(task.backlogCompletedOn).toBeUndefined();
});

test("a Linear change does not undo a newer Klaxon change still on its way", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  vi.stubGlobal("fetch", linear([issueStates("Blocked"), updated("Done", "2028-01-03T00:00:00.000Z")]).send);
  await h.setStatus("done");
  // Linear reports an older edit before Klaxon's write lands.
  await h.poll(node("Blocked", "2028-01-02T00:00:00.000Z"));
  expect((await h.task()).status).toBe("done");
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect((await h.rows()).pushes).toMatchObject([{ state: "done", outcome: "updated", linearState: "Done" }]);
});

test("a key without write access fails visibly and retries stop", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  vi.stubGlobal("fetch", linear([issueStates("Todo"), { body: { errors: [{ message: "x", extensions: { code: "FORBIDDEN" } }] } }]).send);
  await h.setStatus("done");
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const result = await h.rows();
  expect(result.pushes).toMatchObject([{ state: "failed", outcome: "forbidden", attempts: 1 }]);
  expect(result.events).toContain("linear.status_failed");
  const view = await h.owner.query(anyApi.linearStatusSync.get, { workspaceId: h.connection.workspaceId, publicId: "connection" });
  expect(view).toMatchObject({ enabled: true, canWrite: true, pending: 0 });
  expect(view.problem.text).toContain("needs write access");
});

test("transient failures retry with backoff, then give up", async () => {
  vi.useFakeTimers();
  const h = await fixture();
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  const { send, calls } = linear(Array.from({ length: 5 }, () => ({ status: 502 })));
  vi.stubGlobal("fetch", send);
  await h.setStatus("in_progress");
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(calls).toHaveLength(5);
  expect((await h.rows()).pushes).toMatchObject([{ state: "failed", outcome: "transient", attempts: 5 }]);
});

test("with sync off nothing is sent or followed, and turning it on needs write access", async () => {
  vi.useFakeTimers();
  const h = await fixture({ scopes: ["read"], sync: false });
  await h.poll(node("Todo", "2028-01-01T00:00:00.000Z"));
  const { send, calls } = linear([]);
  vi.stubGlobal("fetch", send);
  await h.setStatus("in_progress");
  await h.poll(node("Done", "2028-01-02T00:00:00.000Z", { completedAt: "2028-01-02T00:00:00.000Z" }));
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(calls).toHaveLength(0);
  expect((await h.task()).status).toBe("in_progress");
  expect((await h.rows()).pushes).toEqual([]);
  const target = { workspaceId: h.connection.workspaceId, publicId: "connection", expectedRevision: 2 };
  await expect(h.owner.mutation(anyApi.linearStatusSync.setEnabled, { ...target, operationId: crypto.randomUUID(), enabled: true }))
    .rejects.toThrow(/LINEAR_WRITE_REQUIRED/);
});

test("pasting a key with status sync asks for write access and seals the key for it", async () => {
  const h = await fixture({ scopes: ["read"], sync: false });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { viewer: { id: "viewer" } } })));
  await h.owner.action(anyApi.linearApiKey.connect, { workspaceId: h.connection.workspaceId, publicId: "connection",
    expectedRevision: 2, apiKey, statusSync: true });
  const { connection } = await h.rows();
  expect(connection).toMatchObject({ requestedScopes: ["read", "write"], grantedScopes: ["read", "write"], linearStatusSync: true,
    state: "active", revision: 3 });
  const secret = await h.t.run(async ({ db }) => (await db.query("integrationSecrets").collect())[0]!);
  expect(await openProviderTokens(connection, secret.revision, secret)).toEqual({ accessToken: apiKey });
  // Turning it off keeps the access; turning it back on needs no key.
  const target = { workspaceId: h.connection.workspaceId, publicId: "connection", expectedRevision: 3 };
  await h.owner.mutation(anyApi.linearStatusSync.setEnabled, { ...target, operationId: crypto.randomUUID(), enabled: false });
  expect((await h.rows()).connection.linearStatusSync).toBeUndefined();
  await h.owner.mutation(anyApi.linearStatusSync.setEnabled, { ...target, operationId: crypto.randomUUID(), enabled: true });
  expect((await h.rows()).connection).toMatchObject({ linearStatusSync: true, revision: 3 });
});
