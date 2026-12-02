import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const repository = "Test-Org/Demo";
const prUrl = (n: number) => "https://github.com/" + repository + "/pull/" + n;
type Row = { publicId: string; verification: string; pullRequest?: Record<string, unknown>; task: { publicId: string } };

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/pullRequests.ts": () => import("../convex/pullRequests"),
  } });
  const h = await t.run(async ({ db }) => {
    const owner = await db.insert("users", {});
    const reader = await db.insert("users", {});
    const outsider = await db.insert("users", {});
    const workspaceId = (await ensurePersonalWorkspace(db, owner))._id;
    const otherWorkspaceId = (await ensurePersonalWorkspace(db, outsider))._id;
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: reader, role: "reader", publicId: "reader" });
    const scopes = ["pull_requests:read", "checks:read"];
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId: owner, publicId: "git",
      provider: "github", state: "active", accountId: "fixture", scopeIds: [repository], requestedScopes: scopes, grantedScopes: scopes });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, sealed: "fixture", iv: "fixture" });
    await db.patch(connectionId, { secretRef });
    const task = await db.insert("tasks", taskRecord(workspaceId, "task-a", { title: "Ship the redesign", status: "waiting" }));
    return { owner, reader, outsider, workspaceId, otherWorkspaceId, connectionId, task };
  });
  const as = (subject: typeof h.owner) => t.withIdentity({ subject });
  const add = (taskId: typeof h.task, publicId: string, url: string, label?: string) => as(h.owner).mutation(anyApi.links.apply,
    { workspaceId: h.workspaceId, taskId, operationId: crypto.randomUUID(), command: { kind: "link.add", publicId, url, label } });
  const observe = (publicId: string, fields: Record<string, unknown> = {}) => t.run(async ({ db }) => {
    const link = await db.query("externalLinks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", h.workspaceId).eq("publicId", publicId)).unique();
    const number = Number(link!.canonicalUrl!.split("/").pop());
    await db.patch(link!._id, { githubPullRequest: { connectionId: h.connectionId, repository, number, sourceUpdatedAt: 25,
      state: "open", review: "changes_requested", checks: "failed", ...fields } });
  });
  const list = async (subject = h.owner, numItems = 10, cursor: string | null = null, workspaceId = h.workspaceId) =>
    await as(subject).query(anyApi.pullRequests.list, { workspaceId, paginationOpts: { numItems, cursor } });
  const rows = async (subject = h.owner) => (await list(subject)).page as Row[];
  return { ...h, t, add, observe, list, rows };
}

test("the owner sees verified PR metadata with its task, and plain links are not listed", async () => {
  const h = await setup();
  await h.add(h.task, "pr", prUrl(34), "Redesign shell");
  await h.add(h.task, "plain", "https://example.org/notes");
  await h.observe("pr");
  expect(await h.rows()).toEqual([{
    publicId: "pr", canonicalUrl: prUrl(34), label: "Redesign shell", reference: repository + "#34", repository, number: 34,
    task: { publicId: "task-a", title: "Ship the redesign", status: "waiting" },
    verification: "verified",
    pullRequest: { state: "open", review: "changes_requested", checks: "failed", followUp: "changes_requested", sourceUpdatedAt: 25,
      lane: "review" },
  }]);
});

test("open PRs land in MergeLane lanes from the owner's current direct read", async () => {
  const h = await setup();
  const connection = await h.t.run(({ db }) => db.get(h.connectionId));
  const read = (lane: Record<string, boolean>, review?: string) => ({ review, directRead: {
    ownerId: connection!.userId, connectionRevision: connection!.revision, ...(review && { review }),
    lane: { draft: false, queued: false, approved: false, feedback: false, ...lane } } });
  const cases: [string, Record<string, unknown>, string][] = [
    ["queued", read({ queued: true, approved: true, feedback: true }, "approved"), "merging"],
    ["approved", read({ approved: true, feedback: true }, "approved"), "approved"],
    ["blocked", read({ approved: true, feedback: true }, "changes_requested"), "review"],
    ["discussed", read({ feedback: true }), "review"],
    ["draft", read({ draft: true }), "progress"],
    ["stale", { ...read({ queued: true }), directRead: { ...read({ queued: true }).directRead, connectionRevision: -1 } }, "progress"],
  ];
  for (const [index, [publicId, fields]] of cases.entries()) {
    await h.add(h.task, publicId, prUrl(40 + index));
    await h.observe(publicId, { review: undefined, ...fields });
  }
  const lanes = Object.fromEntries((await h.rows()).map(row => [row.publicId, row.pullRequest?.lane]));
  expect(lanes).toEqual(Object.fromEntries(cases.map(([id, , lane]) => [id, lane])));
  const draft = (await h.rows()).find(row => row.publicId === "draft");
  expect(draft?.pullRequest).toMatchObject({ draft: true });
  // Finished PRs have no lane.
  await h.observe("queued", { state: "merged" });
  expect((await h.rows()).find(row => row.publicId === "queued")?.pullRequest).not.toHaveProperty("lane");
});

test("outsiders and signed-out callers are rejected and a reader never receives the owner's connection data", async () => {
  const h = await setup();
  await h.add(h.task, "pr", prUrl(34));
  await h.observe("pr");
  await expect(h.list(h.outsider)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(h.t.query(anyApi.pullRequests.list, { workspaceId: h.workspaceId, paginationOpts: { numItems: 10, cursor: null } }))
    .rejects.toThrow(/UNAUTHENTICATED/);
  // The owner of another workspace cannot read this one by passing its id, and sees nothing of it in their own.
  expect((await h.list(h.outsider, 10, null, h.otherWorkspaceId)).page).toEqual([]);
  const [row] = await h.rows(h.reader);
  expect(row).toMatchObject({ publicId: "pr", verification: "unverified", reference: repository + "#34" });
  expect(row).not.toHaveProperty("pullRequest");
  // As in links.list, PR metadata is an owner-only view even when a reader holds the linked connection.
  await h.t.run(({ db }) => db.patch(h.connectionId, { userId: h.reader }));
  expect((await h.rows(h.reader))[0]).not.toHaveProperty("pullRequest");
});

test("a revoked, unbacked or other user's connection yields no metadata", async () => {
  const h = await setup();
  await h.add(h.task, "pr", prUrl(34));
  await h.observe("pr");
  const expectUnverified = async () => {
    const [row] = await h.rows();
    expect(row).toMatchObject({ publicId: "pr", verification: "unverified" });
    expect(row).not.toHaveProperty("pullRequest");
  };
  expect((await h.rows())[0].verification).toBe("verified");
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "disconnected" }));
  await expectUnverified();
  await h.t.run(({ db }) => db.patch(h.connectionId, { state: "active", userId: h.reader }));
  await expectUnverified();
  await h.t.run(({ db }) => db.patch(h.connectionId, { userId: h.owner, secretRef: "missing" }));
  await expectUnverified();
  const foreign = await h.t.run(async ({ db }) => {
    const scopes = ["pull_requests:read"];
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId: h.otherWorkspaceId, userId: h.owner,
      publicId: "foreign", provider: "github", state: "active", accountId: "fixture", scopeIds: [repository], requestedScopes: scopes, grantedScopes: scopes });
    await db.patch(id, { secretRef: await db.insert("integrationSecrets", { connectionId: id, revision: 1, sealed: "x", iv: "x" }) });
    return id;
  });
  await h.observe("pr", { connectionId: foreign });
  await expectUnverified();
});

test("removed links and archived tasks are excluded while finished tasks keep their PRs", async () => {
  const h = await setup();
  const [archived, done] = await h.t.run(async ({ db }) => [
    await db.insert("tasks", taskRecord(h.workspaceId, "archived")),
    await db.insert("tasks", taskRecord(h.workspaceId, "done", { status: "done" })),
  ]);
  await h.add(h.task, "kept", prUrl(1));
  await h.add(h.task, "removed", prUrl(2));
  await h.add(done, "merged", prUrl(3));
  await h.add(archived, "hidden", prUrl(4));
  await h.t.run(async ({ db }) => { await db.patch(archived, { status: "archived" }); });
  await h.observe("merged", { state: "merged", review: "approved", checks: "passed" });
  await h.t.withIdentity({ subject: h.owner }).mutation(anyApi.links.apply, { workspaceId: h.workspaceId, taskId: h.task,
    operationId: crypto.randomUUID(), command: { kind: "link.remove", publicId: "removed", expectedRevision: 1 } });
  const rows = await h.rows();
  expect(rows.map(row => row.publicId).sort()).toEqual(["kept", "merged"]);
  expect(rows.find(row => row.publicId === "merged")).toMatchObject({ task: { publicId: "done", status: "done" },
    pullRequest: { state: "merged", followUp: "merged" } });
});

test("pages are bounded and walk every tracked PR exactly once", async () => {
  const h = await setup();
  for (let n = 1; n <= 7; n++) await h.add(h.task, "pr-" + n, prUrl(n));
  await expect(h.list(h.owner, 51)).rejects.toThrow(/between 1 and 50/);
  await expect(h.list(h.owner, 0)).rejects.toThrow(/between 1 and 50/);
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 10; pages++) {
    const result: { page: Row[]; isDone: boolean; continueCursor: string } = await h.list(h.owner, 3, cursor);
    expect(result.page.length).toBeLessThanOrEqual(3);
    seen.push(...result.page.map(row => row.publicId));
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  expect(seen.sort()).toEqual(Array.from({ length: 7 }, (_, i) => "pr-" + (i + 1)).sort());
});
