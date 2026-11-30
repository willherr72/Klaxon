import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { linearWebhookPath } from "../convex/model/linearWebhookHttp";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));
afterEach(() => vi.unstubAllEnvs());

const webhookId = "00000000-0000-4000-8000-000000000001";
const organizationId = "00000000-0000-4000-8000-000000000002";
const signingSecret = "synthetic-signing-secret";
const iso = (ms: number) => new Date(ms).toISOString();
const url = "https://linear.app/synthetic/issue/SYN-1";
const issue = { id: "issue", teamId: "team", assigneeId: "owner", identifier: "SYN-1", title: "Original",
  updatedAt: iso(100), completedAt: null, archivedAt: null, canceledAt: null, priority: 2, dueDate: null,
  state: { name: "Started" }, description: "private description" };
const pollIssue = { kind: "issue", issueId: issue.id, teamId: issue.teamId, assigneeId: issue.assigneeId,
  active: true, sourceUpdatedAt: 100, identifier: issue.identifier, title: issue.title,
  state: issue.state.name, priority: "high", url };
function event(data = {}, envelope = {}) {
  return { webhookId, organizationId, webhookTimestamp: Date.now(), createdAt: iso(100), action: "update",
    type: "Issue", actor: { email: "private@example.invalid" }, url, data: { ...issue, ...data }, ...envelope };
}
async function signature(body: string, secret = signingSecret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))),
    byte => byte.toString(16).padStart(2, "0")).join("");
}

async function fixture() {
  vi.stubEnv("KLAXON_PROVIDER_STORAGE_KEY", "AQ".padEnd(43, "A"));
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/linearWebhooks.ts": () => import("../convex/linearWebhooks"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
  } });
  const row = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const { _id: workspaceId } = await ensurePersonalWorkspace(db, userId);
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "linear", provider: "linear", accountId: "owner", grantedScopes: ["read"], requestedScopes: ["read"],
      scopeIds: ["team", "filtered-team"], state: "active", inactiveIssueAction: "waiting" });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "inert", iv: "inert" });
    await db.patch(connectionId, { secretRef });
    await db.insert("preferences", { ...recordVersion, workspaceId, userId, publicId: "prefs", timezone: "UTC",
      workHours: [], notificationSettings: { enabled: false, webPush: false, native: false },
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      importFilters: [{ provider: "linear", connectionId, excludedObjectIds: ["excluded"], scopeIds: ["team"] }] });
    return { userId, workspaceId, connectionId };
  });
  const register = (expectedHookRevision: number, secret: string) =>
    t.withIdentity({ subject: row.userId }).action(anyApi.linearWebhooks.register, {
      workspaceId: row.workspaceId, publicId: "linear", operationId: crypto.randomUUID(), expectedRevision: 1,
      expectedHookRevision, webhookId, organizationId, signingSecret: secret });
  await register(0, signingSecret);
  const raw = (body: string, mac: string, extra = {}) => t.fetch(linearWebhookPath, { method: "POST",
    headers: { "content-type": "application/json", "linear-signature": mac, ...extra }, body });
  const send = async (payload: unknown, secret = signingSecret) => {
    const body = JSON.stringify(payload, null, 1);
    return raw(body, await signature(body, secret));
  };
  const poll = (expectedCheckpointRevision: number, changes: Record<string, unknown>[]) =>
    t.mutation(anyApi.linearSync.applyPage, { workspaceId: row.workspaceId, connectionId: row.connectionId,
      viewerId: "owner", teamId: "team", expectedConnectionRevision: 1, expectedCheckpointRevision, cursor: "next", changes });
  const rows = () => t.run(async ({ db }) => ({ tasks: await db.query("tasks").collect(),
    versions: await db.query("linearIssueVersions").collect(), links: await db.query("externalLinks").collect(),
    activity: (await db.query("activityEvents").collect()).filter(e => e.action.startsWith("linear.mirror") || e.action === "linear.task_waiting"),
    checkpoints: await db.query("syncCheckpoints").collect() }));
  return { t, row, register, raw, send, poll, rows };
}

test("raw signed delivery and polling share one watermark while only polling advances its checkpoint", async () => {
  const h = await fixture();
  expect((await h.send(event())).status).toBe(200);
  const created = await h.rows();
  expect(created.tasks).toHaveLength(1);
  expect(created.links[0]).toMatchObject({ canonicalUrl: url, cached: { title: issue.title, status: "Started", priority: "high" } });
  expect(created.checkpoints).toEqual([]);
  expect(JSON.stringify(created)).not.toMatch(/private description|private@example/);
  await h.poll(0, [pollIssue]);
  const saved = await h.rows();
  expect(saved.activity).toEqual(created.activity);
  const close = event({ updatedAt: iso(300), completedAt: iso(300), state: { name: "Completed" } });
  expect((await h.send(close)).status).toBe(200);
  const closed = await h.rows();
  expect(closed.tasks[0]).toMatchObject({ status: "waiting", revision: 2 });
  expect(closed.checkpoints).toEqual(saved.checkpoints);
  for (const payload of [close, event(), event({ trashed: true, title: "Trashed", updatedAt: iso(450) })]) {
    expect((await h.send(payload)).status).toBe(200);
  }
  expect(await h.rows()).toEqual(closed);
  const remove = event({ updatedAt: iso(100) }, { action: "remove", createdAt: iso(500) });
  expect((await h.send(remove)).status).toBe(200);
  await h.poll(1, [{ ...pollIssue, sourceUpdatedAt: 400 }]);
  const removed = await h.rows();
  expect(removed.versions[0]).toMatchObject({ sourceUpdatedAt: 500, disposition: "deleted" });
  expect(removed.links[0]?.cached?.status).toBe("Deleted");
  expect(removed.tasks).toEqual(closed.tasks);
  expect((await h.send(remove)).status).toBe(200);
  expect(await h.rows()).toEqual(removed);
});

test("withdrawals only retain local mirrors or attested previous assignments and discard third-party metadata", async () => {
  const h = await fixture();
  await h.poll(0, [pollIssue]);
  const other = { assigneeId: "other", title: "private outside title", updatedAt: iso(200) };
  const transfer = event({ ...other, teamId: "outside" }, { updatedFrom: { teamId: "team", assigneeId: "owner" } });
  for (const payload of [
    transfer, event({ ...other, assigneeId: undefined, id: "known-withdrawal" }, { updatedFrom: { assigneeId: "owner" } }),
    event({ ...other, id: "unknown" }), event({ ...other, id: "unknown-remove" }, { action: "remove" }),
    event({ id: "outside", teamId: "outside" }), event({ id: "filtered", teamId: "filtered-team" }),
    event({ id: "excluded" }), event({ id: "comment" }, { type: "Comment" }),
  ]) expect((await h.send(payload)).status).toBe(200);
  await h.poll(1, [{ ...pollIssue, issueId: "known-withdrawal" }]);
  const saved = await h.rows();
  expect(saved.versions.map(v => v.externalObjectId).sort()).toEqual(["issue", "known-withdrawal"]);
  expect(saved.links).toHaveLength(1);
  expect(saved.links[0]?.cached).toMatchObject({ title: issue.title, status: "Unassigned" });
  expect(saved.tasks[0]?.status).toBe("waiting");
  expect(JSON.stringify(saved)).not.toContain(other.title);
});

test("invalid, stale, tampered, oversized and cross-organization deliveries leave no state", async () => {
  const h = await fixture();
  const before = await h.rows();
  const payload = event();
  const body = JSON.stringify(payload);
  const mac = await signature(body);
  for (const [request, status] of [
    [() => h.raw(body + " ", mac), 401], [() => h.raw(body, "invalid"), 401],
    [() => h.raw("{", mac), 400], [() => h.raw(body, mac, { "content-type": "text/plain" }), 415],
    [() => h.raw("x".repeat(1024 * 1024), mac), 413],
    [() => h.raw(body, mac, { "content-length": "1048576" }), 413],
    [() => h.send(event({}, { webhookTimestamp: Date.now() - 65_000 })), 401],
    [() => h.send(event({}, { webhookTimestamp: Date.now() + 65_000 })), 401],
    [() => h.send(event({}, { organizationId: crypto.randomUUID() })), 401],
    [() => h.send(event({}, { webhookId: crypto.randomUUID() })), 401],
    [() => h.send(event({ archivedAt: undefined })), 400],
    [() => h.send(event({ completedAt: "bad" })), 400],
    [() => h.send(event({ assigneeId: undefined })), 400],
    [() => h.send(event({ assignee: { id: "someone-else" } })), 400],
    [() => h.send(event({ url: "https://other.invalid/private" })), 400],
    [() => h.send(event({}, { action: "remove", createdAt: undefined })), 400],
  ] as const) {
    const result = await request();
    expect(result.status).toBe(status);
    expect(await result.text()).toBe("");
  }
  expect(await h.rows()).toEqual(before);
});

test("a removal arriving before an old poll keeps a metadata-free fence for an assigned issue", async () => {
  const h = await fixture();
  expect((await h.send(event({}, { action: "remove", createdAt: iso(500) }))).status).toBe(200);
  await h.poll(0, [pollIssue]);
  const saved = await h.rows();
  expect(saved.tasks).toEqual([]);
  expect(saved.links).toEqual([]);
  expect(saved.activity).toEqual([]);
  expect(saved.versions).toHaveLength(1);
  expect(saved.versions[0]).toMatchObject({ externalObjectId: issue.id, sourceUpdatedAt: 500, disposition: "deleted" });
});

test("documented nullable omissions in a full issue and an explicit closed state are safe to reconcile", async () => {
  const h = await fixture();
  await h.poll(0, [{ ...pollIssue, deadlineDate: "2028-01-01" }]);
  const lifecycleOmitted = { completedAt: undefined, canceledAt: undefined, archivedAt: undefined };
  const sparse = { ...lifecycleOmitted, updatedAt: iso(150), state: { name: "Started", type: "started" } };
  const original = await h.rows();
  expect((await h.send(event(sparse))).status).toBe(400);
  expect((await h.send(event({ ...sparse, archivedAt: null, dueDate: undefined }))).status).toBe(400);
  expect(await h.rows()).toEqual(original);
  const full = { ...sparse, dueDate: undefined, url, createdAt: iso(50), stateId: "state-a",
    state: { ...sparse.state, id: "state-a", color: "#001122" }, priorityLabel: "High", number: 1,
    prioritySortOrder: 2, sortOrder: 1, labels: [], labelIds: [], releases: [], subscriberIds: [],
    reactionData: [], previousIdentifiers: [] };
  expect((await h.send(event(full))).status).toBe(200);
  const open = await h.rows();
  expect(open.versions[0]).toMatchObject({ sourceUpdatedAt: 150, disposition: "assigned" });
  expect(open.links[0]?.cached?.deadlineDate).toBeUndefined();
  const closed = { ...lifecycleOmitted, state: { name: "Shipped", type: "completed" }, updatedAt: iso(200) };
  expect((await h.send(event(closed))).status).toBe(200);
  const result = await h.rows();
  expect(result.tasks[0]?.status).toBe("waiting");
  expect(result.links[0]?.cached?.status).toBe("Shipped");
  expect(result.versions[0]).toMatchObject({ sourceUpdatedAt: 200, disposition: "inactive" });
  expect((await h.send(event({ ...sparse, updatedAt: iso(300) }))).status).toBe(400);
  expect(await h.rows()).toEqual(result);
});

test("rotation between verification and commit, loss of read scope and loss of membership invalidate delivery", async () => {
  const h = await fixture();
  const old = await h.t.query(anyApi.linearWebhooks.lookup, { webhookId });
  const rotated = "another-synthetic-signing-secret";
  await h.register(1, rotated);
  expect(await h.t.mutation(anyApi.linearSync.applyWebhook, { proof: old.proof, change: pollIssue })).toBe(false);
  expect((await h.send(event())).status).toBe(401);
  expect((await h.send(event(), rotated)).status).toBe(200);
  const before = await h.rows();
  const current = await h.t.query(anyApi.linearWebhooks.lookup, { webhookId });
  await h.t.run(async ({ db }) => {
    const prefs = (await db.query("preferences").unique())!;
    await db.patch(prefs._id, { importFilters: [{ provider: "linear", excludedObjectIds: [issue.id] }] });
  });
  expect(await h.t.mutation(anyApi.linearSync.applyWebhook, { proof: current.proof,
    change: { ...pollIssue, title: "Now excluded", sourceUpdatedAt: 200 } })).toBe(true);
  expect(await h.rows()).toEqual(before);
  await h.t.run(({ db }) => db.patch(h.row.connectionId, { grantedScopes: ["write"] }));
  expect((await h.send(event({ updatedAt: iso(300) }), rotated)).status).toBe(401);
  await h.t.run(async ({ db }) => {
    await db.patch(h.row.connectionId, { grantedScopes: ["read"] });
    await db.delete((await db.query("memberships").unique())!._id);
  });
  expect((await h.send(event({ updatedAt: iso(300) }), rotated)).status).toBe(401);
  expect(await h.rows()).toEqual(before);
});

test("two workspaces can bind the same Linear account and team without crossing signatures or mirrors", async () => {
  const h = await fixture();
  const second = await h.t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const { _id: workspaceId } = await ensurePersonalWorkspace(db, userId);
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId, publicId: "linear",
      provider: "linear", accountId: "owner", requestedScopes: ["read"], grantedScopes: ["read"], scopeIds: ["team"], state: "active" });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "inert", sealed: "inert" });
    await db.patch(connectionId, { secretRef });
    return { workspaceId, userId };
  });
  const secondId = crypto.randomUUID();
  const secondSecret = "different-workspace-synthetic-secret";
  await h.t.withIdentity({ subject: second.userId }).action(anyApi.linearWebhooks.register, {
    workspaceId: second.workspaceId, publicId: "linear", operationId: crypto.randomUUID(), expectedRevision: 1,
    expectedHookRevision: 0, webhookId: secondId, organizationId, signingSecret: secondSecret });
  expect((await h.send(event({}, { webhookId: secondId }))).status).toBe(401);
  expect((await h.send(event(), secondSecret)).status).toBe(401);
  expect((await h.rows()).tasks).toEqual([]);
  // Unrecognized routing fields in a signed payload carry no authority.
  expect((await h.send(event({}, { workspaceId: second.workspaceId }))).status).toBe(200);
  expect((await h.send(event({ title: "Second workspace source" }, { webhookId: secondId }), secondSecret)).status).toBe(200);
  const rows = await h.rows();
  expect(rows.tasks.map(t => [t.workspaceId, t.title])).toEqual([
    [h.row.workspaceId, issue.title], [second.workspaceId, "Second workspace source"],
  ]);
});
