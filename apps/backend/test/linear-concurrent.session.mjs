import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { activateFixtureConnection } from "../../web/test/planner-fixture.mjs";
import { withLocalProvider } from "./provider.local.mjs";

test("two Linear deliveries racing from one saved cursor import one issue and preserve later owner edits", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, adminKey }) => {
    const adapters = Array.from({ length: 2 }, () => {
      const client = new ConvexHttpClient(url, { logger: false });
      client.setAdminAuth(adminKey);
      return client;
    });
    const [admin] = adapters;
    const credentials = { username: "linear-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    const { _id: workspaceId } = await owner.mutation("workspaces:ensurePersonal", {});
    const teamId = "fixture-team";
    const { connectionId, expectedConnectionRevision, accountId } = await activateFixtureConnection(
      { url, adminKey, admin, owner, workspaceId },
      { provider: "linear", accountId: "fixture-viewer", requestedScopes: ["read"], scopeIds: [teamId] });
    const address = { workspaceId, connectionId, expectedConnectionRevision };
    const checkpoint = () => admin.function("integrationSync:read", undefined, { ...address, stream: "assigned_issues", scopeId: teamId });
    const paginationOpts = { cursor: null, numItems: 10 };
    const rows = async table => {
      const result = await admin.query("_system/cli/tableData", { table, order: "asc", paginationOpts });
      assert.ok(result.isDone, "fixture row count must fit one page");
      return result.page;
    };
    const activity = async () => {
      const result = await owner.query("activity:list", { workspaceId, paginationOpts });
      assert.ok(result.isDone);
      return result.page;
    };
    const issue = { id: "fixture-issue", identifier: "FIX-41", title: "Replace the valve",
      url: "https://linear.app/fixture/issue/FIX-41", team: { id: teamId }, assignee: { id: accountId },
      updatedAt: "2026-10-03T14:22:00Z", priority: 2, state: { name: "In progress" },
      dueDate: null, archivedAt: null, completedAt: null, canceledAt: null };
    const page = (expectedCheckpointRevision, requestCursor, nodes, endCursor) => ({
      ...address, teamId, expectedCheckpointRevision, requestCursor,
      graphPage: { data: { viewer: { id: accountId, assignedIssues: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } },
    });
    const apply = (client, args) => client.function("linearSync:applyGraphPage", undefined, args);
    const start = "start+/17==";
    const next = "next+/18==";
    assert.deepEqual(await apply(admin, page(0, null, [], start)), { revision: 1 });
    assert.partialDeepStrictEqual(await checkpoint(), { revision: 1, cursor: start });
    const previousActivity = await activity();
    const delivery = page(1, start, [issue], next);
    const race = await Promise.allSettled(adapters.map(client => apply(client, delivery)));
    assert.deepEqual(race.filter(r => r.status === "fulfilled").map(r => r.value), [{ revision: 2 }]);
    const rejected = race.filter(r => r.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /LINEAR_CHECKPOINT_CONFLICT/);
    assert.partialDeepStrictEqual(await checkpoint(), { revision: 2, cursor: next });

    const tasks = await rows("tasks");
    const links = await rows("externalLinks");
    const versions = await rows("linearIssueVersions");
    assert.equal(tasks.length, 1);
    assert.equal(links.length, 1);
    assert.equal(versions.length, 1);
    const [task] = tasks;
    const [link] = links;
    assert.partialDeepStrictEqual(task, { workspaceId, revision: 1, title: issue.title, status: "inbox" });
    assert.partialDeepStrictEqual(link, { workspaceId, taskId: task._id, connectionId, externalObjectId: issue.id,
      relationship: "managed_mirror", revision: 1 });
    assert.partialDeepStrictEqual(versions[0], { workspaceId, connectionId, externalObjectId: issue.id,
      sourceUpdatedAt: Date.parse(issue.updatedAt), disposition: "assigned" });
    const [event, ...unchanged] = await activity();
    assert.partialDeepStrictEqual(event, { action: "linear.mirror_created", targetPublicId: link.publicId, revision: 1 });
    assert.deepEqual(unchanged, previousActivity);

    const patch = { title: "My valve verification", status: "waiting", waitingReason: "Awaiting parts", estimateMinutes: 40 };
    await owner.mutation("tasks:apply", { workspaceId, operationId: randomUUID(), command: {
      kind: "task.update", publicId: task.publicId, expectedRevision: task.revision, patch,
    } });
    const edited = await owner.query("tasks:get", { workspaceId, publicId: task.publicId });
    assert.partialDeepStrictEqual(edited, { ...patch, _id: task._id, revision: 2 });
    const editedActivity = await activity();
    await assert.rejects(apply(admin, delivery), /LINEAR_CHECKPOINT_CONFLICT/);
    await assert.rejects(apply(admin, page(2, start, [issue], null)), /LINEAR_CHECKPOINT_CONFLICT/);
    assert.partialDeepStrictEqual(await checkpoint(), { revision: 2, cursor: next });
    assert.deepEqual(await apply(admin, page(2, next, [issue], null)), { revision: 3 });
    assert.partialDeepStrictEqual(await checkpoint(), { revision: 3, cursor: null });
    assert.deepEqual(await rows("tasks"), [edited]);
    assert.deepEqual(await rows("externalLinks"), links);
    assert.deepEqual(await rows("linearIssueVersions"), versions);
    assert.deepEqual(await activity(), editedActivity);
  }, 3462);
});
