import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

test("two personal tasks can reference the same Linear issue through the app and remain independent of its mirror", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/linearSync.ts": () => import("../convex/linearSync"),
    "../convex/integrationSync.ts": () => import("../convex/integrationSync"),
  } });
  const userId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: userId });
  const workspaceId = (await owner.mutation(api.workspaces.ensurePersonal, {}))._id;
  const connectionId = await t.run(async ({ db }) => {
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId,
      publicId: "fixture-account", provider: "linear", accountId: "viewer", requestedScopes: ["read"],
      grantedScopes: ["read"], scopeIds: ["fixture-team"], state: "active", inactiveIssueAction: "waiting" });
    const secretRef = await db.insert("integrationSecrets", { connectionId: id, revision: 1, sealed: "inert", iv: "inert" });
    await db.patch(id, { secretRef });
    return id;
  });
  const issue = { id: "fixture-issue", team: { id: "fixture-team" }, assignee: { id: "viewer" },
    identifier: "FIX-42", url: "https://linear.app/fixture/issue/FIX-42", priority: 3,
    dueDate: null, canceledAt: null, archivedAt: null };
  const task = (publicId: string) => owner.query(api.tasks.get, { workspaceId, publicId });
  const paginationOpts = { numItems: 10, cursor: null };
  const links = async (taskId: Id<"tasks">) =>
    (await owner.query(api.links.list, { workspaceId, taskId, paginationOpts })).page;
  async function addTask(publicId: string, title: string) {
    await owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
      command: { kind: "task.create", publicId, title, status: "ready" } });
    const created = await task(publicId);
    if (!created) throw new Error("Created task was not readable through tasks:get");
    await owner.mutation(api.links.apply, { workspaceId, taskId: created._id, operationId: crypto.randomUUID(),
      command: { kind: "link.add", publicId: publicId + "-link", url: issue.url, label: title } });
    return created;
  }
  const first = await addTask("inspect", "Inspect pump");
  const second = await addTask("document", "Document the repair");
  const firstLinks = await links(first._id);
  const secondLinks = await links(second._id);
  for (const [rows, personal] of [[firstLinks, first], [secondLinks, second]] as const) {
    expect(rows).toMatchObject([{ publicId: personal.publicId + "-link", relationship: "reference",
      revision: 1, canonicalUrl: issue.url, label: personal.title, editable: true }]);
  }

  function sync(expectedCheckpointRevision: number, title: string, state: string, completedAt: string | null = null) {
    const updatedAt = new Date(Date.UTC(2028, 0, 1 + expectedCheckpointRevision)).toISOString();
    const assignedIssues = {
      nodes: [{ ...issue, title, state: { name: state }, updatedAt, completedAt }],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
    return t.mutation(internal.linearSync.applyGraphPage, { workspaceId, connectionId, expectedConnectionRevision: 1,
      expectedCheckpointRevision, teamId: issue.team.id, requestCursor: null,
      graphPage: { data: { viewer: { id: issue.assignee.id, assignedIssues } } } });
  }
  await sync(0, "Investigate pump failure", "In progress");
  const inbox = await owner.query(api.tasks.list, { workspaceId, filter: { kind: "status", status: "inbox" }, paginationOpts });
  expect(inbox.page).toHaveLength(1);
  const mirror = inbox.page[0]!;
  expect(await links(mirror._id)).toMatchObject([{ revision: 1, relationship: "managed_mirror", canonicalUrl: issue.url }]);
  await owner.mutation(api.tasks.apply, { workspaceId, operationId: crypto.randomUUID(), command: {
    kind: "task.update", publicId: first.publicId, expectedRevision: first.revision, patch: { status: "done" },
  } });
  const completed = await task(first.publicId);
  expect(completed).toMatchObject({ status: "done", revision: 2 });
  expect(await task(second.publicId)).toEqual(second);
  await sync(1, "Pump repaired", "In review");
  expect(await links(mirror._id)).toMatchObject([{ revision: 2, relationship: "managed_mirror",
    linearIssue: { title: "Pump repaired", status: "In review" } }]);
  await sync(2, "Pump repaired", "Resolved", "2028-01-03T00:00:00Z");
  expect(await task(mirror.publicId)).toMatchObject({ status: "waiting", revision: 2 });
  expect(await links(mirror._id)).toMatchObject([{ revision: 3, relationship: "managed_mirror",
    linearIssue: { title: "Pump repaired", status: "Resolved" } }]);
  expect(await task(first.publicId)).toEqual(completed);
  expect(await task(second.publicId)).toEqual(second);
  expect(await links(first._id)).toEqual(firstLinks);
  expect(await links(second._id)).toEqual(secondLinks);
});
