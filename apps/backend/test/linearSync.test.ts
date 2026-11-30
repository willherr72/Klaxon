import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { providerTitleDigest } from "../convex/model/connectionPolicy";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const issue = { kind: "issue", issueId: "issue-1", teamId: "team-a", sourceUpdatedAt: 100, assigneeId: "viewer",
  active: true, identifier: "ENG-1", title: "Provider title", state: "In progress", priority: "high",
  deadlineDate: "2028-02-29", url: "https://linear.app/example/issue/ENG-1" };
const deleted = { kind: "deleted", issueId: issue.issueId, teamId: issue.teamId, sourceUpdatedAt: 200 };

async function fixture(inactiveIssueAction?: "keep" | "waiting") {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/activity.ts": () => import("../convex/activity"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
  } });
  const seed = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const { _id: workspaceId } = await ensurePersonalWorkspace(db, userId);
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "account", provider: "linear", accountId: "viewer", grantedScopes: ["read"], requestedScopes: ["read"],
      scopeIds: ["team-a", "team-b"], state: "active", inactiveIssueAction });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "inert", iv: "inert" });
    await db.patch(connectionId, { secretRef });
    return { workspaceId, connectionId, userId };
  });
  const args = { workspaceId: seed.workspaceId, connectionId: seed.connectionId, expectedConnectionRevision: 1,
    viewerId: "viewer", teamId: "team-a", cursor: "next" };
  const apply = (expectedCheckpointRevision: number, changes: Record<string, unknown>[], override = {}) =>
    t.mutation(anyApi.linearSync.applyPage, { ...args, ...override, expectedCheckpointRevision, changes });
  const rows = () => t.run(async ({ db }) => ({ tasks: await db.query("tasks").collect(),
    links: await db.query("externalLinks").collect(), versions: await db.query("linearIssueVersions").collect(),
    checkpoints: await db.query("syncCheckpoints").collect(), activity: await db.query("activityEvents").collect() }));
  return { t, ...seed, apply, rows };
}

test("one assigned issue seeds one inbox task; subsequent source edits and withdrawal preserve local planning and manual links", async () => {
  const h = await fixture();
  await h.apply(0, [issue, issue]);
  const first = await h.rows();
  expect(first.tasks).toHaveLength(1);
  expect(first.tasks[0]).toMatchObject({ title: issue.title, status: "inbox", priority: "none" });
  expect(first.tasks[0]!.deadline).toBeUndefined();
  expect(first.links[0]).toMatchObject({ relationship: "managed_mirror", label: issue.identifier,
    cached: { title: issue.title, status: issue.state, deadlineDate: issue.deadlineDate } });
  const taskId = first.tasks[0]!._id;
  await h.t.run(async ({ db }) => {
    await db.patch(taskId, { title: "Local next action", plannedDate: "2028-03-01", priority: "urgent", status: "waiting" });
    const manual = await db.insert("tasks", { ...recordVersion, workspaceId: h.workspaceId, publicId: "manual", title: "Verify",
      status: "ready", priority: "normal", rank: 1 });
    await db.insert("externalLinks", { ...recordVersion, workspaceId: h.workspaceId, connectionId: h.connectionId, taskId: manual,
      provider: "linear", publicId: "manual-link", externalObjectId: issue.issueId, relationship: "reference" });
  });
  const before = await h.rows();
  const changed = { ...issue, title: "New source title", sourceUpdatedAt: 110, priority: "urgent", deadlineDate: "2028-03-15" };
  await h.apply(1, [changed]);
  await h.apply(2, [changed, issue]);
  const after = await h.rows();
  expect(after.tasks).toEqual(before.tasks);
  expect(after.links[1]).toEqual(before.links[1]);
  expect(after.links[0]).toMatchObject({ _id: first.links[0]!._id, revision: 2, cached: { title: changed.title } });
  expect(after.links[0]!.importedTaskTitleDigest).toBe(await providerTitleDigest(issue.title));
  expect(after.activity.map(event => event.action)).toEqual(["linear.mirror_created", "linear.mirror_refreshed"]);
  expect(after.activity[1]?.patch?.map(field => field.field)).toEqual(["priority", "deadlineDate"]);
  expect(after.activity[1]?.reason).toBe("Source priority and deadline changed.");
  expect(JSON.stringify(after.activity)).not.toContain(changed.title);
  await h.apply(3, [{ ...changed, active: false, state: "Completed", sourceUpdatedAt: 120 }]);
  expect((await h.rows()).links[0]).toMatchObject({ cached: { status: "Completed" } });
  await h.apply(4, [{ ...changed, assigneeId: "another-person", title: "Outside assignment", sourceUpdatedAt: 130 }]);
  expect((await h.rows()).links[0]).toMatchObject({ cached: { status: "Unassigned", title: changed.title } });
  await h.apply(5, [deleted]);
  const removed = await h.rows();
  expect(removed.tasks).toEqual(before.tasks);
  expect(removed.links[0]).toMatchObject({ cached: { status: "Deleted" } });
  await h.apply(6, [changed]);
  expect((await h.rows()).links).toEqual(removed.links);
});

test("an old closing watermark accepts one matching refresh and preserves strict replay afterward", async () => {
  const h = await fixture("waiting");
  await h.apply(0, [issue]);
  const first = await h.rows();
  const closed = { ...issue, active: false, state: "Resolved", title: "Final source title", sourceUpdatedAt: 120 };
  await h.t.run(async ({ db }) => {
    await db.patch(first.versions[0]!._id, { disposition: "inactive", sourceUpdatedAt: 120 });
    await db.patch(first.links[0]!._id, { cached: { ...first.links[0]!.cached, status: "Resolved" }, revision: 2 });
  });
  const legacy = await h.rows();
  await expect(h.apply(1, [{ ...closed, state: "Cancelled" }])).rejects.toThrow("LINEAR_VERSION_CONFLICT");
  expect(await h.rows()).toEqual(legacy);
  await h.apply(1, [closed]);
  const refreshed = await h.rows();
  expect(refreshed.links[0]).toMatchObject({ revision: 3, cached: { title: closed.title, status: closed.state } });
  expect(refreshed.tasks).toEqual(first.tasks);
  await h.apply(2, [closed]);
  const replayed = await h.rows();
  expect(replayed.links).toEqual(refreshed.links);
  expect(replayed.activity).toEqual(refreshed.activity);
  await expect(h.apply(3, [{ ...closed, title: "Different same-version title" }])).rejects.toThrow("LINEAR_VERSION_CONFLICT");
  expect(await h.rows()).toEqual(replayed);
});

test("tombstones, unassigned issues and account-specific exclusions never create a stale managed task", async () => {
  const h = await fixture();
  await h.t.run(({ db }) => db.insert("preferences", { ...recordVersion, workspaceId: h.workspaceId, userId: h.userId,
    publicId: "prefs", timezone: "UTC", workHours: [], autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
    notificationSettings: { enabled: false, webPush: false, native: false },
    importFilters: [{ provider: "linear", connectionId: h.connectionId, excludedObjectIds: ["excluded"] }] }));
  await h.apply(0, [deleted, { ...issue, issueId: "other", assigneeId: "other-user" }, { ...issue, issueId: "excluded" }]);
  await h.apply(1, [issue, { ...issue, issueId: "other", sourceUpdatedAt: 90 }]);
  const after = await h.rows();
  expect(after.tasks).toHaveLength(0);
  expect(after.versions.map(row => row.externalObjectId).sort()).toEqual(["issue-1", "other"]);
  expect(JSON.stringify(after.versions)).not.toContain(issue.title);
});

test("team cursors are independent and a stale withdrawal from the original team cannot erase a newer assignment", async () => {
  const h = await fixture();
  await h.apply(0, [issue]);
  const moved = { ...issue, teamId: "team-b", identifier: "NEW-1", sourceUpdatedAt: 500 };
  await h.apply(0, [moved], { teamId: "team-b" });
  await h.apply(1, [{ ...deleted, sourceUpdatedAt: 450 }]);
  const after = await h.rows();
  expect(after.tasks).toHaveLength(1);
  expect(after.links).toHaveLength(1);
  expect(after.links[0]).toMatchObject({ label: "NEW-1", cached: { status: issue.state } });
  expect(after.checkpoints.map(row => row.revision).sort()).toEqual([1, 2]);
});

test("a separate selected account has an independent mirror, while omitted source fields clear only its cached metadata", async () => {
  const h = await fixture("waiting");
  const otherId = await h.t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId: h.workspaceId,
      userId: h.userId, publicId: "second-account", provider: "linear", accountId: "second-viewer",
      grantedScopes: ["read"], requestedScopes: ["read"], scopeIds: ["team-a"], state: "active" });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "inert", iv: "inert" });
    await db.patch(connectionId, { secretRef });
    return connectionId;
  });
  await h.apply(0, [issue]);
  const override = { connectionId: otherId, viewerId: "second-viewer" };
  const second = { ...issue, assigneeId: "second-viewer" };
  await h.apply(0, [second], override);
  const { url, priority, deadlineDate, ...withoutOptionalFields } = second;
  await h.apply(1, [{ ...withoutOptionalFields, sourceUpdatedAt: 101 }], override);
  const after = await h.rows();
  expect(after.tasks).toHaveLength(2);
  expect(after.links[0]).toMatchObject({ canonicalUrl: url, cached: { priority, deadlineDate } });
  expect(after.links[1]!.cached).toEqual({ title: issue.title, status: issue.state });
  expect(after.links[1]!.canonicalUrl).toBeUndefined();
  await h.apply(1, [{ ...issue, active: false, sourceUpdatedAt: 102 }]);
  await h.apply(2, [{ ...withoutOptionalFields, active: false, sourceUpdatedAt: 102 }], override);
  const closed = await h.rows();
  expect(closed.tasks.find(task => task._id === after.links[0]!.taskId)).toMatchObject({ status: "waiting", revision: 2 });
  expect(closed.tasks.find(task => task._id === after.links[1]!.taskId)).toEqual(after.tasks[1]);
});

test.each([
  { active: false, state: "Resolved" }, { active: false, state: "Canceled" }, { active: false, state: "Archived" },
  { active: true, assigneeId: null }, { active: true, assigneeId: "another-viewer" },
])("a fresh withdrawal %j moves the untouched mirror after metadata refresh and can be undone from activity", async withdrawal => {
  const h = await fixture("waiting");
  await h.apply(0, [issue, { ...issue, sourceUpdatedAt: 102, title: "Refreshed source title" }]);
  const close = { ...issue, ...withdrawal, sourceUpdatedAt: 104 };
  const before = await h.rows();
  const task = before.tasks[0]!;
  await h.apply(1, [{ ...close, sourceUpdatedAt: 101 }]);
  expect((await h.rows()).tasks).toEqual(before.tasks);
  await h.apply(2, [close, close]);
  const moved = await h.rows();
  expect(moved.tasks[0]).toMatchObject({ _id: task._id, revision: 2, status: "waiting", waitingReason: expect.stringMatching(/Linear/) });
  const changes = moved.activity.filter(event => event.target.kind === "task");
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({ target: { kind: "task", id: task._id }, targetPublicId: task.publicId,
    actor: { kind: "integration", connectionId: h.connectionId }, origin: "integration", outcome: "applied",
    beforeRevision: 1, afterRevision: 2, undoEligible: true });
  expect(JSON.stringify(changes)).not.toContain(issue.title);
  const owner = h.t.withIdentity({ subject: h.userId });
  await owner.mutation(anyApi.activity.undo, { workspaceId: h.workspaceId, eventId: changes[0]!._id,
    expectedRevision: 2, operationId: crypto.randomUUID() });
  await h.apply(3, [close, { ...close, sourceUpdatedAt: 105 }]);
  const restored = (await h.rows()).tasks[0]!;
  expect(restored).toMatchObject({ _id: task._id, revision: 3, status: "inbox" });
  expect(restored.waitingReason).toBeUndefined();
});

test("enabling after closure preserves prior inactive tasks, including on a newer inactive observation", async () => {
  const h = await fixture();
  await h.apply(0, [issue]);
  const before = await h.rows();
  const close = { ...issue, active: false, state: "Closed", sourceUpdatedAt: 120 };
  await h.apply(1, [close]);
  await h.t.run(({ db }) => db.patch(h.connectionId, { inactiveIssueAction: "waiting" }));
  await h.apply(2, [close, { ...close, sourceUpdatedAt: 121 }]);
  expect((await h.rows()).tasks).toEqual(before.tasks);
  await h.apply(3, [{ ...issue, sourceUpdatedAt: 122 }, { ...close, sourceUpdatedAt: 123 }]);
  expect((await h.rows()).tasks[0]).toMatchObject({ revision: 2, status: "waiting" });
});

test("the waiting transition marks the published plan stale, preserves its block and allows an ordinary status edit", async () => {
  const h = await fixture("waiting");
  await h.apply(0, [issue]);
  const task = (await h.rows()).tasks[0]!;
  const startAt = Date.now() + 2 * 86_400_000;
  const localDate = new Date(startAt).toISOString().slice(0, 10);
  const { planId, block } = await h.t.run(async ({ db }) => {
    const common = { ...recordVersion, workspaceId: h.workspaceId, localDate, timezone: "UTC" };
    const planId = await db.insert("dayPlans", { ...common, publicId: "plan", source: "manual",
      publishedAt: Date.now(), focusTaskIds: [task._id] });
    const blockId = await db.insert("timeBlocks", { ...common, publicId: "block", taskId: task._id,
      planId, startAt, endAt: startAt + 60_000, locked: true, origin: "manual" });
    return { planId, block: (await db.get(blockId))! };
  });
  await h.apply(1, [{ ...issue, active: false, sourceUpdatedAt: 120 }]);
  expect(await h.t.run(({ db }) => db.get(planId))).toMatchObject({ revision: 2, staleTaskPublicIds: [task.publicId] });
  expect(await h.t.run(({ db }) => db.get(block._id))).toEqual(block);
  await h.t.withIdentity({ subject: h.userId }).mutation(anyApi.tasks.apply, { workspaceId: h.workspaceId,
    operationId: crypto.randomUUID(), command: { kind: "task.update", publicId: task.publicId,
      expectedRevision: 2, patch: { status: "ready", waitingReason: null } } });
  expect((await h.rows()).tasks[0]).toMatchObject({ status: "ready", revision: 3 });
});

test("opt-in respects owner edits, every other task status, excluded issues, pause and source deletion", async () => {
  const h = await fixture("waiting");
  const statuses = ["ready", "in_progress", "waiting", "done", "archived"] as const;
  const ids = [...statuses, "edited", "excluded", "deleted", "eligible"];
  await h.apply(0, ids.map(issueId => ({ ...issue, issueId })));
  const created = await h.rows();
  const taskId = (id: string) => created.links.find(link => link.externalObjectId === id)!.taskId;
  const edited = created.tasks.find(task => task._id === taskId("edited"))!;
  await h.t.withIdentity({ subject: h.userId }).mutation(anyApi.tasks.apply, { workspaceId: h.workspaceId,
    operationId: crypto.randomUUID(), command: { kind: "task.update", publicId: edited.publicId,
      expectedRevision: 1, patch: { title: "Owner edit" } } });
  await h.t.run(async ({ db }) => {
    for (const status of statuses) await db.patch(taskId(status), { status });
    await db.insert("preferences", { ...recordVersion, workspaceId: h.workspaceId, userId: h.userId, publicId: "prefs",
      timezone: "UTC", workHours: [], autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: false, webPush: false, native: false },
      importFilters: [{ provider: "linear", connectionId: h.connectionId, excludedObjectIds: ["excluded"] }] });
    await db.patch(h.connectionId, { state: "paused" });
  });
  const before = await h.rows();
  const close = ids.map(issueId => issueId === "deleted" ? { ...deleted, issueId } :
    { ...issue, issueId, active: false, sourceUpdatedAt: 120 });
  await expect(h.apply(1, close)).rejects.toThrow();
  expect(await h.rows()).toEqual(before);
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "active" }));
  await h.apply(1, close);
  const after = await h.rows();
  expect(after.tasks.filter(task => task._id !== taskId("eligible"))).toEqual(
    before.tasks.filter(task => task._id !== taskId("eligible")));
  expect(after.tasks.find(task => task._id === taskId("eligible"))).toMatchObject({ status: "waiting" });
});

test("a bad page, stale cursor, revoked connection or conflicting source timestamp rolls back the whole page", async () => {
  const h = await fixture();
  await h.apply(0, [issue]);
  const before = await h.rows();
  for (const [revision, changes, override] of [
    [0, [deleted], {}], [1, [deleted], { viewerId: "other" }], [1, [deleted], { teamId: "other" }],
    [1, [deleted, { ...issue, teamId: "team-b" }], {}], [1, [{ ...issue, title: "divergent" }], {}],
    [1, [deleted, { ...issue, issueId: "bad", deadlineDate: "2028-02-30" }], {}],
    [1, [deleted, { ...issue, issueId: "bad", url: "https://linear.app.other.invalid/issue" }], {}],
    [1, Array.from({ length: 51 }, () => deleted), {}],
  ] as const) {
    await expect(h.apply(revision, [...changes], override)).rejects.toThrow();
    expect(await h.rows()).toEqual(before);
  }
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "disconnected" }));
  await expect(h.apply(1, [deleted])).rejects.toThrow();
  expect(await h.rows()).toEqual(before);
});
