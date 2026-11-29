import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const localDate = "2035-01-08";
const at = (time: string) => Date.parse(localDate + "T" + time + "Z");
afterEach(() => vi.useRealTimers());

async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/planning.ts": () => import("../convex/planning"),
    "../convex/agentPlans.ts": () => import("../convex/agentPlans"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
  } });
  const tokenHash = "a".repeat(64);
  const workspacePublicId = "confirmed-placement";
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, workspacePublicId);
    const { ownerId } = (await db.get(workspaceId))!;
    await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, publicId: "agent", label: "Planner",
      scopes: ["planning:preview"], tokenHash, expiresAt: at("17:00"), ...recordVersion });
    await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "settings", timezone: "UTC",
      workHours: [{ weekday: 0, startMinute: 540, endMinute: 1020 }], breaks: [], bufferMinutes: 10,
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true, discretionaryMinutes: 0 },
      notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [], ...recordVersion });
    const selected = await db.insert("tasks", taskRecord(workspaceId, "selected", { title: "Inspect pump", estimateMinutes: 30 }));
    const waiting = await db.insert("tasks", taskRecord(workspaceId, "waiting", { status: "waiting", estimateMinutes: 30 }));
    const unselected = await db.insert("tasks", taskRecord(workspaceId, "unselected", { estimateMinutes: 30 }));
    const healthy = await db.insert("tasks", taskRecord(workspaceId, "healthy", { estimateMinutes: 30 }));
    const planId = await db.insert("dayPlans", { workspaceId, localDate, publicId: "plan", timezone: "UTC",
      focusTaskIds: [selected, waiting, unselected, healthy], publishedAt: 1, source: "manual", needsReplan: true,
      staleTaskPublicIds: ["selected", "waiting", "unselected"], ...recordVersion });
    const block = (taskId: typeof selected, start: string, end: string) => db.insert("timeBlocks", {
      workspaceId, planId, taskId, publicId: start, startAt: at(start), endAt: at(end), origin: "automation",
      localDate, timezone: "UTC", locked: true, ...recordVersion,
    });
    const selectedBlock = await block(selected, "09:00", "09:30");
    await block(waiting, "10:00", "10:30");
    await block(unselected, "11:00", "11:30");
    await block(healthy, "12:00", "12:30");
    return { workspaceId, ownerId, planId, selected, selectedBlock };
  });
  const { workspaceId, ownerId, planId } = ids;
  const owner = t.withIdentity({ subject: ownerId });
  const selection = { localDate, taskPublicIds: ["waiting", "healthy", "selected"], expectedDayPlanRevision: 1 };
  const preview = () => owner.mutation(anyApi.planning.preview, { workspaceId, ...selection, operationId: crypto.randomUUID() });
  const agentPreview = () => t.mutation(anyApi.agentPlans.preview, { workspacePublicId, tokenHash, ...selection,
    operationId: crypto.randomUUID(), reason: "Review the current placement" });
  const apply = (publicId: string) => owner.mutation(anyApi.planning.apply, { workspaceId, publicId,
    expectedRevision: 1, operationId: crypto.randomUUID() });
  const pending = () => owner.query(anyApi.agentPlans.pending, { workspaceId });
  const approve = (publicId: string) => owner.mutation(anyApi.agentPlans.approve, { workspaceId, publicId,
    expectedRevision: 1, operationId: crypto.randomUUID() });
  const plan = () => t.run(({ db }) => db.get(planId));
  const work = () => t.run(async ({ db }) => [await db.query("tasks").collect(), await db.query("timeBlocks").collect()]);
  return { ...ids, t, owner, preview, agentPreview, apply, pending, approve, plan, work };
}

test("a priority-only edit on a published day is resolved by reviewing its existing allocation", async () => {
  const f = await fixture();
  await f.t.run(({ db }) => db.patch(f.planId, { needsReplan: undefined, staleTaskPublicIds: undefined }));
  await f.owner.mutation(anyApi.tasks.apply, { workspaceId: f.workspaceId, operationId: crypto.randomUUID(),
    command: { kind: "task.update", publicId: "selected", expectedRevision: 1, patch: { priority: "urgent" } } });
  expect(await f.plan()).toMatchObject({ revision: 2, staleTaskPublicIds: ["selected"] });
  const before = await f.work();
  const proposal = await f.owner.mutation(anyApi.planning.preview, { workspaceId: f.workspaceId, localDate,
    taskPublicIds: ["selected"], expectedDayPlanRevision: 2, operationId: crypto.randomUUID() });
  expect(proposal.confirmedTaskPublicIds).toEqual(["selected"]);
  await f.apply(proposal.publicId);
  const plan = await f.owner.query(anyApi.planning.getDayPlan, { workspaceId: f.workspaceId, localDate });
  expect(plan.needsReplan).toBe(false);
  expect(await f.work()).toEqual(before);
});

test.each([true, false])("only a disclosed, selected task with sufficient unchanged time is cleared (locked=%s)", async locked => {
  const f = await fixture();
  await f.t.run(({ db }) => db.patch(f.selectedBlock, { locked }));
  const before = await f.work();
  const proposal = await f.preview();
  expect(proposal.placements).toEqual([]);
  expect(proposal.confirmedTaskPublicIds).toEqual(["selected"]);
  expect(await f.plan()).toMatchObject({ staleTaskPublicIds: ["selected", "waiting", "unselected"] });
  await f.apply(proposal.publicId);
  expect(await f.plan()).toMatchObject({ needsReplan: true, staleTaskPublicIds: ["waiting", "unselected"] });
  expect(await f.work()).toEqual(before);
});

test("agent and owner review disclose the selected task name before approval", async () => {
  const f = await fixture();
  const proposal = await f.agentPreview();
  expect(proposal.confirmedTasks).toEqual([{ taskPublicId: "selected", taskTitle: "Inspect pump" }]);
  expect(await f.pending()).toEqual([proposal]);
  await f.approve(proposal.publicId);
  expect(await f.plan()).toMatchObject({ needsReplan: true, staleTaskPublicIds: ["waiting", "unselected"] });
});

test("applying a historical preview cannot clear a review it never disclosed", async () => {
  const f = await fixture();
  const proposal = await f.preview();
  await f.t.run(async ({ db }) => {
    const revision = (await db.query("planRevisions").unique())!;
    const { placements, unscheduled } = revision.previewSummary!;
    await db.patch(revision._id, { previewSummary: { placements, unscheduled } });
  });
  await f.apply(proposal.publicId);
  expect(await f.plan()).toMatchObject({ staleTaskPublicIds: ["selected", "waiting", "unselected"] });
});

test("a changed task revision invalidates the confirmation", async () => {
  const f = await fixture();
  const proposal = await f.preview();
  expect(proposal.confirmedTaskPublicIds).toEqual(["selected"]);
  await f.t.run(({ db }) => db.patch(f.selected, { estimateMinutes: 45, revision: 2 }));
  await expect(f.apply(proposal.publicId)).rejects.toThrow("PLAN_CONTEXT_CHANGED");
  expect(await f.plan()).toMatchObject({ revision: 1, staleTaskPublicIds: ["selected", "waiting", "unselected"] });
});

test("a planner without access to the owner's calendar cannot confirm an unchanged placement", async () => {
  const f = await fixture();
  const plannerId = await f.t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    await db.insert("memberships", { workspaceId: f.workspaceId, userId, publicId: "planner", role: "planner", ...recordVersion });
    return userId;
  });
  const planner = f.t.withIdentity({ subject: plannerId });
  const proposal = await planner.mutation(anyApi.planning.preview, { workspaceId: f.workspaceId, localDate,
    taskPublicIds: ["selected"], expectedDayPlanRevision: 1, operationId: crypto.randomUUID() });
  expect(proposal.confirmedTaskPublicIds ?? []).toEqual([]);
  await planner.mutation(anyApi.planning.apply, { workspaceId: f.workspaceId, publicId: proposal.publicId,
    expectedRevision: 1, operationId: crypto.randomUUID() });
  expect((await f.plan())!.staleTaskPublicIds).toContain("selected");
});

test.each(["deadline", "outside hours", "overlap", "meeting buffer", "uncertain Outlook", "past"])(
  "preserves a review when the existing block has an unresolved constraint (%s)", async issue => {
    if (issue === "past") vi.setSystemTime(at("09:31"));
    const f = await fixture();
    await f.t.run(async ({ db }) => {
      if (issue === "deadline") await db.patch(f.selected, { deadline: { kind: "instant", at: at("08:00") } });
      if (issue === "outside hours") await db.patch(f.selectedBlock, { startAt: at("08:00"), endAt: at("08:30") });
      if (issue === "overlap") await db.insert("timeBlocks", { workspaceId: f.workspaceId, publicId: "handover", title: "Handover",
        startAt: at("09:15"), endAt: at("09:25"), localDate, timezone: "UTC", origin: "manual", locked: true, ...recordVersion });
      if (issue === "meeting buffer" || issue === "uncertain Outlook") {
        const connectionId = await db.insert("integrationConnections", { workspaceId: f.workspaceId, userId: f.ownerId,
          publicId: "connection", accountId: "synthetic", provider: "outlook", scopeIds: ["selected"], state: "active", ...recordVersion });
        if (issue === "meeting buffer") await db.insert("calendarEvents", { workspaceId: f.workspaceId, connectionId,
          publicId: "meeting", externalEventId: "meeting", provider: "outlook", startAt: at("09:35"), endAt: at("10:00"),
          localDate, timezone: "UTC", allDay: false, availability: "busy", lastSeenAt: 1, ...recordVersion });
        else await db.insert("syncCheckpoints", { workspaceId: f.workspaceId, connectionId, publicId: "checkpoint",
          stream: "calendar_events:selected", outlookRecoveryOwnerId: f.ownerId, ...recordVersion });
      }
    });
    const proposal = await f.preview();
    expect(proposal.confirmedTaskPublicIds ?? []).toEqual([]);
    await f.apply(proposal.publicId);
    expect((await f.plan())!.staleTaskPublicIds).toContain("selected");
  });

test("a confirmation expires when its unchanged placement starts inside the review period", async () => {
  vi.setSystemTime(at("08:55"));
  const f = await fixture();
  const proposal = await f.preview();
  expect(proposal.expiresAt).toBe(at("09:00"));
  vi.setSystemTime(at("09:01"));
  await expect(f.apply(proposal.publicId)).rejects.toThrow("PLAN_EXPIRED");
  expect((await f.plan())!.staleTaskPublicIds).toContain("selected");
});
