import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

const node = {
  id: "issue", identifier: "EX-1", title: "Inspect valve", assignee: { id: "viewer" }, team: { id: "team" },
  state: { name: "In progress" }, updatedAt: "2028-01-01T00:00:00.001Z",
  archivedAt: null, completedAt: null, canceledAt: null, priority: 3, dueDate: "2028-02-29",
  url: "https://linear.app/example/issue/EX-1", description: "private description",
};
const after = "Ab+/09==";
function page(nodes: unknown[], hasNextPage = false, endCursor: string | null = null, viewer = "viewer") {
  return { data: { viewer: { id: viewer, assignedIssues: { nodes, pageInfo: { hasNextPage, endCursor } } } } };
}

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
  } });
  const scope = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, userId))._id;
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "fixture", provider: "linear", accountId: "viewer", grantedScopes: ["read"], requestedScopes: ["read"],
      scopeIds: ["team"], state: "active" });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "inert", iv: "inert" });
    await db.patch(connectionId, { secretRef });
    await db.insert("preferences", { ...recordVersion, workspaceId, userId, publicId: "prefs", timezone: "UTC", workHours: [],
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: false, webPush: false, native: false },
      importFilters: [{ provider: "linear", connectionId, excludedObjectIds: ["excluded"] }] });
    return { workspaceId, connectionId };
  });
  const apply = (expectedCheckpointRevision: number, requestCursor: string | null, graphPage: unknown, teamId = "team") =>
    t.mutation(internal.linearSync.applyGraphPage, { ...scope, expectedConnectionRevision: 1,
      expectedCheckpointRevision, requestCursor, graphPage, teamId });
  const rows = () => t.run(async ({ db }) => ({ tasks: await db.query("tasks").collect(),
    links: await db.query("externalLinks").collect(), versions: await db.query("linearIssueVersions").collect(),
    checkpoints: await db.query("syncCheckpoints").collect(), activity: await db.query("activityEvents").collect() }));
  return { t, scope, apply, rows };
}

test("assigned pages commit exact continuations, apply exclusions and replay without duplicate local effects", async () => {
  const h = await setup();
  const first = page([node, { ...node, id: "excluded" }], true, after);
  expect(await h.apply(0, null, first)).toEqual({ revision: 1 });
  const saved = await h.rows();
  expect(saved.checkpoints[0]).toMatchObject({ revision: 1, cursor: after });
  expect(saved.tasks).toHaveLength(1);
  expect(saved.tasks[0]).toMatchObject({ title: node.title, status: "inbox", priority: "none" });
  expect(saved.links[0]).toMatchObject({ externalObjectId: node.id, label: node.identifier, canonicalUrl: node.url,
    cached: { title: node.title, status: node.state.name, priority: "normal", deadlineDate: node.dueDate } });
  expect(saved.versions).toHaveLength(1);
  expect(saved.versions[0]).toMatchObject({ sourceUpdatedAt: 1830297600001, disposition: "assigned" });
  expect(JSON.stringify(saved)).not.toContain(node.description);
  for (const [revision, cursor] of [[0, null], [1, null], [1, "ab+/09=="]] as const) {
    await expect(h.apply(revision, cursor, first)).rejects.toThrow("LINEAR_CHECKPOINT_CONFLICT");
    expect(await h.rows()).toEqual(saved);
  }
  await h.apply(1, after, page([node], false, "last-edge"));
  const { checkpoints, ...rest } = await h.rows();
  expect(checkpoints[0]).toMatchObject({ revision: 2 });
  expect(checkpoints[0]?.cursor).toBeUndefined();
  expect(rest).toEqual({ tasks: saved.tasks, links: saved.links, versions: saved.versions, activity: saved.activity });
  await h.apply(2, null, page([]));
  expect((await h.rows()).links).toEqual(saved.links);
});

test("partial responses, malformed later nodes and mismatched scopes leave the entire checkpoint and mirror intact", async () => {
  const h = await setup();
  await h.apply(0, null, page([node], true, after));
  const before = await h.rows();
  const updated = { ...node, updatedAt: "2028-01-02T00:00:00Z", title: "New title" };
  const { dueDate, ...partial } = updated;
  for (const response of [
    { ...page([updated]), errors: [{ message: "private failure" }] }, { data: null },
    { ...page([updated]), hasNext: true, pending: [{ id: "more-nodes" }] },
    { data: { viewer: { id: "viewer", assignedIssues: { nodes: [] } } } },
    page([updated, partial]), page([updated, { ...node, updatedAt: "2028-02-30T00:00:00Z" }]),
    page([updated, { ...node, updatedAt: "2028-01-01T00:00:00.0001Z" }]), page([updated, { ...node, priority: 5 }]),
    page([updated, { ...node, assignee: { id: "other" } }]), page([updated, { ...node, team: { id: "other" } }]),
    page([updated, { ...node, dueDate: "2028-02-30" }]), page([], false, null, "other"),
    page([updated], true, null), page([updated], true, after), page(Array(51).fill(updated)),
  ]) {
    await expect(h.apply(1, after, response)).rejects.toThrow();
    expect(await h.rows()).toEqual(before);
  }
  await expect(h.apply(0, null, page([]), "unselected")).rejects.toThrow("INTEGRATION_UNAVAILABLE");
  await h.t.run(({ db }) => db.patch(h.scope.connectionId, { grantedScopes: [] }));
  await expect(h.apply(1, after, page([updated]))).rejects.toThrow("INTEGRATION_UNAVAILABLE");
  await h.t.run(async ({ db }) => {
    await db.patch(h.scope.connectionId, { grantedScopes: ["read"] });
    await db.patch(h.scope.workspaceId, { ownerId: await db.insert("users", {}) });
  });
  await expect(h.apply(1, after, page([updated]))).rejects.toThrow("WORKSPACE_UNAVAILABLE");
  expect(await h.rows()).toEqual(before);
});

test("an explicit closure refreshes source state while the owner’s planning and absent issues survive", async () => {
  const h = await setup();
  await h.apply(0, null, page([node]));
  const task = (await h.rows()).tasks[0]!;
  await h.t.run(({ db }) => db.patch(task._id, { title: "My action", status: "waiting" }));
  await h.apply(1, null, page([{ ...node, state: { name: "Shipped" }, completedAt: "2028-01-03T00:00:00Z",
    updatedAt: "2028-01-03T00:00:00Z" }]));
  await h.apply(2, null, page([]));
  const rows = await h.rows();
  expect(rows.tasks[0]).toMatchObject({ title: "My action", status: "waiting" });
  expect(rows.links[0]?.cached?.status).toBe("Shipped");
  expect(rows.versions[0]?.disposition).toBe("inactive");
});
