import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { applyTaskDomainCommand } from "../convex/model/taskDomain";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const url = "t3-thread://v2/local/mcp:launch:abc";
const canonicalUrl = "https://app.t3.codes/threads/local/mcp%3Alaunch%3Aabc";
const running = { state: "running", sourceUpdatedAt: 100 };
const completed = { state: "completed", sourceUpdatedAt: 200 };
async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/agentPlanningContext.ts": () => import("../convex/agentPlanningContext"),
  } });
  const auth = { workspacePublicId: "work", tokenHash: "d".repeat(64) };
  const { workspaceId, ownerId, editorId, taskId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "work");
    const { ownerId } = (await db.get(workspaceId))!;
    const editorId = await db.insert("users", {});
    await db.insert("memberships", { workspaceId, userId: ownerId, role: "owner", publicId: "owner", ...recordVersion });
    await db.insert("memberships", { workspaceId, userId: editorId, role: "planner", publicId: "editor", ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, label: "Dot", publicId: "dot",
      scopes: ["planning:read"], tokenHash: auth.tokenHash, expiresAt: Date.now() + 60_000, ...recordVersion });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "test", {
      priority: "urgent", status: "in_progress", waitingReason: "84 opens so far",
    }));
    await db.insert("tasks", taskRecord(workspaceId, "other"));
    return { workspaceId, ownerId, editorId, taskId };
  });
  const owner = t.withIdentity({ subject: ownerId });
  const editor = t.withIdentity({ subject: editorId });
  const paginationOpts = { cursor: null, numItems: 10 };
  const links = (client = owner) => client.query(anyApi.links.list, { workspaceId, taskId, paginationOpts });
  const apply = (command: object, client = owner, operationId = crypto.randomUUID()) =>
    client.mutation(anyApi.links.apply, { workspaceId, taskId, command: { publicId: "link", ...command }, operationId });
  await apply({ kind: "link.add", url });
  const tracking = { kind: "link.tracking", enabled: true, expectedRevision: 1 };
  const poll = (client = owner) => client.query(anyApi.links.tracked, { workspaceId, paginationOpts });
  const report = (observation: typeof running | null, previousAttempt: number | null = null, client = owner) =>
    client.mutation(anyApi.links.observe, { workspaceId, publicId: "link", expectedRevision: 2, previousAttempt, observation });
  const work = (client = owner, revision = 2) =>
    client.query(anyApi.links.work, { workspaceId, publicId: "link", revision });
  const queue = () => owner.query(anyApi.agenda.nextUp, { workspaceId, localDate: "2026-12-31" });
  const dot = () => t.query(anyApi.agentPlanningContext.nextUp, auth);
  return { t, owner, workspaceId, work, editor, taskId, apply, links, poll, report, queue, dot, tracking };
}

test("opt-in tracking keeps assigned work out of recommendations until handback, including after a run finishes", async () => {
  const { t, taskId, apply, links, poll, report, queue, dot, tracking } = await fixture();
  expect((await queue()).recommendations[0].publicId).toBe("test");
  expect((await poll()).page).toEqual([]);
  const operation = crypto.randomUUID();
  const receipt = await apply(tracking, undefined, operation);
  expect(await apply(tracking, undefined, operation)).toEqual(receipt);
  expect((await poll()).page).toEqual([{ publicId: "link", canonicalUrl, revision: 2 }]);
  expect(await queue()).toMatchObject({ eligibleCount: 1, recommendations: [{ publicId: "other" }],
    tracked: [{ publicId: "test", link: { publicId: "link", revision: 2 } }] });
  const initial = await queue();
  await report(running);
  const first = (await links()).page[0].work;
  expect(first).toEqual({ ...running, checkedAt: expect.any(Number) });
  await report(completed, first.checkedAt);
  const result = await queue();
  expect(result).toEqual(initial);
  expect(result.tracked[0].sessionUrl).toBe(canonicalUrl);
  const agent = await dot();
  expect(agent.tracked[0].work).toMatchObject(completed);
  expect(agent.tracked[0]).not.toHaveProperty("link");
  expect(JSON.stringify(agent)).not.toContain("mcp");
  expect(await t.run(({ db }) => db.get(taskId))).toMatchObject({
    status: "in_progress", revision: 1, waitingReason: "84 opens so far",
  });
  await apply({ ...tracking, expectedRevision: 2, enabled: false });
  expect((await poll()).page).toEqual([]);
  expect((await queue()).recommendations[0].publicId).toBe("test");
});

test("a late, failed or older poll cannot replace the last confirmed observation", async () => {
  const { apply, links, work, report, tracking } = await fixture();
  await apply(tracking);
  await report(completed);
  const confirmed = (await links()).page[0].work;
  expect(await work()).toEqual(confirmed);
  await report(running);
  await report(running, confirmed.checkedAt);
  expect((await links()).page[0].work).toEqual(confirmed);
  await report(null, confirmed.checkedAt);
  const unavailable = (await links()).page[0].work;
  expect(unavailable).toEqual({ ...confirmed, unavailableAt: expect.any(Number) });
  expect(await work()).toEqual(unavailable);
  await report({ ...running, sourceUpdatedAt: 300 }, unavailable.unavailableAt);
  expect((await links()).page[0].work).toEqual({ state: "running", sourceUpdatedAt: 300, checkedAt: expect.any(Number) });
});

test("only the owner can opt in and poll, replacement and removal invalidate pending reads", async () => {
  const { editor, apply, links, poll, report, tracking } = await fixture();
  await expect(apply(tracking, editor)).rejects.toThrow("FORBIDDEN");
  await apply(tracking);
  await expect(poll(editor)).rejects.toThrow("FORBIDDEN");
  await expect(report(completed, null, editor)).rejects.toThrow("FORBIDDEN");
  await report(completed);
  expect((await links(editor)).page[0].work).toBeUndefined();
  await apply({ kind: "link.edit", expectedRevision: 2, url: url + "new" });
  expect((await links()).page[0].work).toBeUndefined();
  await expect(report(completed)).rejects.toThrow("REVISION_CONFLICT");
  await apply({ ...tracking, expectedRevision: 3 });
  await apply({ kind: "link.remove", expectedRevision: 4 });
  expect((await poll()).page).toEqual([]);
  await expect(report(running)).rejects.toThrow("NOT_FOUND");
});

test("one tracked thread per task, and closing the task stops polling and reporting", async () => {
  const { t, taskId, apply, poll, report, tracking } = await fixture();
  await apply(tracking);
  await apply({ kind: "link.add", publicId: "other-link", url: url + "2" });
  await expect(apply({ ...tracking, publicId: "other-link" })).rejects.toThrow("ALREADY_EXISTS");
  await t.run(({ db }) => db.patch(taskId, { status: "done" }));
  expect((await poll()).page).toEqual([]);
  await expect(report(running)).rejects.toThrow("INVALID_STATE");
});

test("a tracked session outside the ranked sample stays visible to its owner and respects planning exclusions", async () => {
  const { t, taskId, apply, tracking, queue, dot } = await fixture();
  await apply(tracking);
  const { workspaceId, ownerId } = await t.run(async ({ db }) => {
    const { workspaceId } = (await db.get(taskId))!;
    const { ownerId } = (await db.get(workspaceId))!;
    await db.patch(taskId, { priority: "normal", rank: 100 });
    for (let n = 0; n < 24; n++) await db.insert("tasks", taskRecord(workspaceId, "busy-" + n, { status: "in_progress" }));
    return { workspaceId, ownerId };
  });
  expect(await queue()).toMatchObject({ partial: true, tracked: [{ publicId: "test" }] });
  await t.run(async ({ db }) => {
    await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "prefs", ...recordVersion,
      timezone: "America/Chicago", workHours: [], breaks: [], bufferMinutes: 0,
      notificationSettings: { enabled: false, native: false, webPush: false },
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true, discretionaryMinutes: 0,
        excludedTaskPublicIds: ["test"], excludedProjectPublicIds: [] }, importFilters: [] });
  });
  expect((await dot()).tracked).toEqual([]);
});

test("a planner cannot use link edits to silently turn off the owner's tracker", async () => {
  const { apply, editor, tracking, links } = await fixture();
  await apply(tracking);
  expect((await links(editor)).page[0].editable).toBe(false);
  await expect(apply({kind: "link.remove", expectedRevision: 2}, editor)).rejects.toThrow("FORBIDDEN");
  await expect(apply({kind: "link.edit", expectedRevision: 2, url: url + "other"}, editor)).rejects.toThrow("FORBIDDEN");
});

test("closed tasks leave the live tracking index, and reopening resumes the same session", async () => {
  const { t, taskId, apply, poll, tracking, queue } = await fixture();
  await apply(tracking);
  const workspaceId = await t.run(async ({ db }) => {
    const { workspaceId } = (await db.get(taskId))!;
    for (let n = 0; n < 33; n++) {
      const publicId = "old-" + n;
      const otherId = await db.insert("tasks", taskRecord(workspaceId, publicId));
      await db.insert("externalLinks", { workspaceId, taskId: otherId, publicId, ...recordVersion,
        canonicalUrl: canonicalUrl + n, provider: "t3", relationship: "reference",
        t3Tracking: { ownerId: (await db.get(workspaceId))!.ownerId } });
      await applyTaskDomainCommand(db, workspaceId, { kind: "task.update", publicId, expectedRevision: 1, patch: { status: "done" } });
    }
    return workspaceId;
  });
  expect(await queue()).toMatchObject({ partial: false, tracked: [{ publicId: "test" }] });
  expect((await poll()).isDone).toBe(true);
  await t.run(({ db }) => applyTaskDomainCommand(db, workspaceId, { kind: "task.archive", publicId: "test", expectedRevision: 1 }));
  expect((await poll()).page).toEqual([]);
  await t.run(({ db }) => applyTaskDomainCommand(db, workspaceId, { kind: "task.restore", publicId: "test", expectedRevision: 2 }));
  expect((await poll()).page).toMatchObject([{ canonicalUrl }]);
});

test("the deployment's automatic import hold suppresses desktop polling", async () => {
  const { apply, tracking, poll, queue } = await fixture();
  await apply(tracking);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  try {
    expect((await poll()).page).toEqual([]);
    expect((await queue()).recommendations[0].publicId).toBe("other");
  } finally {
    vi.unstubAllEnvs();
  }
  expect((await poll()).page).toHaveLength(1);
});

test("status and availability sync independently from both assignment and ranking documents", async () => {
  const { t, apply, work, poll, tracking, report, editor, queue } = await fixture();
  await apply(tracking);
  const assignments = await poll();
  const before = await queue();
  const link = () => t.run(({ db }) => db.query("externalLinks").unique());
  const original = await link();
  await report(running);
  expect(await link()).toEqual(original);
  expect(await poll()).toEqual(assignments);
  expect(await queue()).toEqual(before);
  const known = await work();
  expect(known).toMatchObject(running);
  await expect(work(editor)).rejects.toThrow("FORBIDDEN");
  expect(await work(undefined, 1)).toBeNull();
  await report({ ...running, sourceUpdatedAt: 150 }, known.checkedAt);
  expect(await work()).toEqual(known);
  await report(null, known.checkedAt);
  const failed = await work();
  await report(null, failed.unavailableAt);
  expect(await work()).toEqual(failed);
  await report(running, failed.unavailableAt);
  expect(await work()).toEqual({ ...running, checkedAt: expect.any(Number) });
  await apply({ ...tracking, enabled: false, expectedRevision: 2 });
  expect(await work()).toBeNull();
  await apply({ ...tracking, expectedRevision: 3 });
  expect(await work(undefined, 4)).toEqual({});
});

test("five tracked threads and 25 tasks stay under 100 MB for 20 daily transitions per thread over 30 days", async () => {
  const { t, owner, workspaceId, apply, tracking, report, work } = await fixture();
  await apply(tracking);
  await t.run(async ({ db }) => {
    const description = "x".repeat(1024);
    for (const task of await db.query("tasks").collect()) await db.patch(task._id, { description });
    const { ownerId } = (await db.get(workspaceId))!;
    for (let n = 1; n <= 23; n++) {
      const taskId = await db.insert("tasks", taskRecord(workspaceId, "task-" + n, { description, rank: n }));
      if (n < 5) await db.insert("externalLinks", { workspaceId, taskId, publicId: "link-" + n, ...recordVersion,
        canonicalUrl: canonicalUrl + n, provider: "t3", relationship: "reference", t3Tracking: { ownerId } });
    }
  });
  await report(running);
  const previousAttempt = (await work()).checkedAt;
  const mutationBytes = await owner.mutation(async ctx => {
    await ctx.runMutation(anyApi.links.observe, { workspaceId, publicId: "link", expectedRevision: 2,
      previousAttempt, observation: completed });
    const { bytesRead, bytesWritten } = await ctx.meta.getTransactionMetrics();
    expect(bytesWritten.used).toBeGreaterThan(0);
    return bytesRead.used + bytesWritten.used;
  });
  const readBytes = await owner.query(async ctx => {
    expect(await ctx.runQuery(anyApi.links.work, { workspaceId, publicId: "link", revision: 2 })).toMatchObject(completed);
    return (await ctx.meta.getTransactionMetrics()).bytesRead.used;
  });
  // Assume separate uncached status reads on the desktop and phone, plus one
  // daily reconnect of the queue and assignment page. Document bytes only.
  const startupBytes = await owner.query(async ctx => {
    const queue = await ctx.runQuery(anyApi.agenda.nextUp, { workspaceId, localDate: "2026-12-31" });
    expect(queue.tracked).toHaveLength(5);
    await ctx.runQuery(anyApi.links.tracked, { workspaceId, paginationOpts: { cursor: null, numItems: 25 } });
    return (await ctx.meta.getTransactionMetrics()).bytesRead.used;
  });
  const daily = startupBytes + 10 * readBytes + 5 * 20 * (mutationBytes + 2 * readBytes);
  expect(daily * 30).toBeLessThan(100_000_000);
});

test("only a distinct completed run can refresh a completed result with the same state", async () => {
  const { owner, workspaceId, apply, tracking, report, work } = await fixture();
  await apply(tracking);
  await report(completed);
  const original = await work();
  const later = { ...completed, sourceUpdatedAt: 350 };
  await report(later, original.checkedAt);
  expect(await work()).toEqual(original);
  const refresh = (sourceUpdatedAt: number) => owner.mutation(anyApi.links.observe, { workspaceId, publicId: "link",
    expectedRevision: 2, previousAttempt: original.checkedAt, observation: { ...completed, sourceUpdatedAt }, newRun: true });
  await refresh(completed.sourceUpdatedAt);
  expect(await work()).toEqual(original);
  await refresh(later.sourceUpdatedAt);
  expect(await work()).toMatchObject(later);
  await refresh(400);
  expect(await work()).toMatchObject(later);
});
