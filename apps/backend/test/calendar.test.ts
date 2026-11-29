import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, onTestFinished, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const ms = (value: string) => Date.parse(value);
const operationId = () => crypto.randomUUID();

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/calendar.ts": () => import("../convex/calendar"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/planning.ts": () => import("../convex/planning"),
  } });
  const { ownerId, outsiderId, workspaceId } = await t.run(async ({ db }) => {
    const ownerId = await db.insert("users", {});
    const outsiderId = await db.insert("users", {});
    const workspaceId = await db.insert("workspaces", { ownerId, publicId: "test", name: "test", ...recordVersion });
    await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    return { ownerId, outsiderId, workspaceId };
  });
  const user = t.withIdentity({ subject: ownerId });
  const list = (localDate: string, view: "day" | "week" = "day", timezone = "UTC") =>
    user.query(anyApi.calendar.list, { workspaceId, localDate, view, timezone });
  const block = (command: Record<string, unknown>, id = operationId()) =>
    user.mutation(anyApi.calendar.apply, { workspaceId, operationId: id, command });
  const prefs = (preferences: Record<string, unknown>, expectedRevision = 0) =>
    user.mutation(anyApi.planning.updatePreferences, { workspaceId, operationId: operationId(), expectedRevision, preferences });
  const preview = (localDate: string, taskPublicIds: string[], expectedDayPlanRevision: number | null = null) =>
    user.mutation(anyApi.planning.preview, { workspaceId, operationId: operationId(), localDate, taskPublicIds, expectedDayPlanRevision });
  const applyPlan = (publicId: string, expectedRevision = 1, id = operationId()) =>
    user.mutation(anyApi.planning.apply, { workspaceId, operationId: id, publicId, expectedRevision });
  return { t, user, ownerId, outsiderId, workspaceId, list, block, prefs, preview, applyPlan };
}

test("day-plan reads wrap empty and populated results on request under the same workspace permissions", async () => {
  const { t, user, outsiderId, workspaceId } = await setup();
  const args = { workspaceId, localDate: "2028-03-12" };
  const snapshot = { ...args, envelope: true };
  expect(await user.query(anyApi.planning.getDayPlan, args)).toBeNull();
  expect(await user.query(anyApi.planning.getDayPlan, snapshot)).toEqual({ plan: null });
  await t.run(({ db }) => db.insert("dayPlans", { ...args, publicId: "day", timezone: "UTC",
    source: "manual", focusTaskIds: [], ...recordVersion }));
  const saved = await user.query(anyApi.planning.getDayPlan, args);
  expect(saved).toMatchObject({ publicId: "day", revision: 1 });
  expect(await user.query(anyApi.planning.getDayPlan, snapshot)).toEqual({ plan: saved });
  await expect(t.withIdentity({ subject: outsiderId }).query(anyApi.planning.getDayPlan, snapshot))
    .rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("an expired Outlook window warns its owner even on an empty day and stops at the window boundary", async () => {
  const { t, ownerId, outsiderId, workspaceId, list } = await setup();
  const connection = await t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "fixture-outlook",
      provider: "outlook", accountId: "fixture", requestedScopes: ["Calendars.ReadBasic"], grantedScopes: ["Calendars.ReadBasic"],
      scopeIds: ["selected"], state: "active", ...recordVersion });
    await db.insert("syncCheckpoints", { workspaceId, connectionId, publicId: "expired", stream: "calendar_events:selected",
      outlookRecoveryOwnerId: ownerId, outlookWindow: { startAt: ms("2028-03-12T12:00Z"), endAt: ms("2028-03-13T00:00Z") },
      ...recordVersion });
    await db.insert("memberships", { workspaceId, userId: outsiderId, publicId: "reader", role: "reader", ...recordVersion });
    return connectionId;
  });
  expect(await list("2028-03-12")).toMatchObject({ outlookMayBeStale: true, events: [] });
  expect((await list("2028-03-13")).outlookMayBeStale).toBeUndefined();
  const member = await t.withIdentity({ subject: outsiderId }).query(anyApi.calendar.list, {
    workspaceId, localDate: "2028-03-12", view: "day", timezone: "UTC" });
  expect(member.outlookMayBeStale).toBeUndefined();
  await t.run(({ db }) => db.patch(connection, { state: "disconnected" }));
  expect((await list("2028-03-12")).outlookMayBeStale).toBeUndefined();
});

test("manual placement checks the requested interval for Outlook uncertainty alongside known conflicts", async () => {
  const { t, user, ownerId, outsiderId, workspaceId, block } = await setup();
  const startAt = ms("2028-03-12T12:00Z");
  const endAt = ms("2028-03-12T13:00Z");
  const halfHour = 30 * 60_000;
  const check = (start: number, end: number) => user.query(anyApi.calendar.checkPlacement, { workspaceId, startAt: start, endAt: end });
  const checkpointId = await t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId: ownerId,
      provider: "outlook", publicId: "outlook", accountId: "synthetic", state: "active", scopeIds: ["selected"] });
    await db.insert("calendarEvents", { ...recordVersion, workspaceId, connectionId, provider: "outlook", publicId: "busy",
      externalEventId: "busy", title: "Private title", startAt, endAt: startAt + halfHour, timezone: "UTC", localDate: "2028-03-12",
      allDay: false, availability: "busy", lastSeenAt: 1 });
    return db.insert("syncCheckpoints", { ...recordVersion, workspaceId, connectionId, publicId: "checkpoint",
      stream: "calendar_events:selected", outlookWindow: { startAt, endAt } });
  });
  const conflicts = [{ kind: "event", publicId: "busy", startAt, endAt: startAt + halfHour }];
  expect(await check(startAt, endAt)).toEqual({ conflicts });
  await t.run(({ db }) => db.patch(checkpointId, { outlookRecoveryOwnerId: ownerId }));
  expect(await check(startAt, endAt)).toEqual({ conflicts, outlookMayBeStale: true });
  expect(await check(startAt + halfHour, endAt)).toEqual({ conflicts: [], outlookMayBeStale: true });
  expect(await check(endAt, endAt + halfHour)).toEqual({ conflicts: [] });
  await block({ kind: "block.create", publicId: "manual", title: "Manual", startAt: startAt + halfHour, endAt });

  const args = { workspaceId, startAt, endAt: startAt + halfHour };
  await expect(t.withIdentity({ subject: outsiderId }).query(anyApi.calendar.checkPlacement, args)).rejects.toThrow("WORKSPACE_UNAVAILABLE");
  await t.run(async ({ db }) => {
    const member = (await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId).eq("userId", ownerId)).unique())!;
    await db.patch(member._id, { role: "reader" });
    await db.patch(workspaceId, { ownerId: outsiderId });
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: outsiderId, publicId: "new-owner", role: "owner" });
  });
  expect(await user.query(anyApi.calendar.checkPlacement, args)).toEqual({ conflicts: [] });
});

test("manual planning reports Outlook uncertainty only to the current owner for an overlapping search", async () => {
  const { t, workspaceId, ownerId, outsiderId, preview, applyPlan } = await setup();
  const date = "2028-03-13";
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 30 }));
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "prior-owner-outlook",
      provider: "outlook", accountId: "account", scopeIds: ["selected"], state: "active", ...recordVersion });
    await db.insert("syncCheckpoints", { workspaceId, connectionId, publicId: "expired", stream: "calendar_events:selected",
      outlookRecoveryOwnerId: ownerId, outlookWindow: { startAt: ms("2028-03-13T08:00Z"), endAt: ms("2028-03-13T10:00Z") },
      ...recordVersion });
  });
  const warned = await preview(date, ["work"]);
  expect(warned).toMatchObject({ outlookMayBeStale: true });
  expect(await preview("2028-03-14", ["work"])).not.toHaveProperty("outlookMayBeStale");
  expect(await applyPlan(warned.publicId)).toMatchObject({ revision: 2 });
  const priorOwner = await preview(date, ["work"], 1);
  await t.run(async ({ db }) => {
    const membership = (await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId).eq("userId", ownerId)).unique())!;
    await db.patch(workspaceId, { ownerId: outsiderId });
    await db.patch(membership._id, { role: "planner" });
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: outsiderId, role: "owner", publicId: "new-owner" });
  });
  await expect(applyPlan(priorOwner.publicId)).rejects.toThrow("PLAN_CONTEXT_CHANGED");
  const formerOwner = await preview(date, ["work"], 1);
  expect(formerOwner).not.toHaveProperty("outlookMayBeStale");
  expect(await applyPlan(formerOwner.publicId)).toMatchObject({ revision: 2 });
});

test("calendar uses overlapping intervals and local DST boundaries, including old enclosing blocks", async () => {
  const { t, workspaceId, list } = await setup();
  await t.run(async ({ db }) => {
    for (const [publicId, start, end] of [
      ["ends-at-boundary", "2028-03-10T05:00:00Z", "2028-03-12T06:00:00Z"],
      ["enclosing", "2027-02-01T00:00:00Z", "2029-02-01T00:00:00Z"],
      ["crosses-midnight", "2028-03-12T05:00:00Z", "2028-03-12T07:00:00Z"],
      ["starts-at-boundary", "2028-03-13T05:00:00Z", "2028-03-13T06:00:00Z"],
    ]) {
      await db.insert("timeBlocks", { workspaceId, publicId, title: publicId, startAt: ms(start), endAt: ms(end),
        timezone: "UTC", localDate: start.slice(0, 10), locked: false, origin: "manual", ...recordVersion });
    }
  });
  const day = await list("2028-03-12", "day", "America/Chicago");
  expect(day).toMatchObject({ startAt: ms("2028-03-12T06:00:00Z"), endAt: ms("2028-03-13T05:00:00Z") });
  expect(day.blocks.map((row: { publicId: string }) => row.publicId)).toEqual(["enclosing", "crosses-midnight"]);
  const week = await list("2028-10-31", "week", "America/Chicago");
  expect(week.endAt - week.startAt).toBe(169 * 60 * 60 * 1000);
});

test("calendar redacts busy-only metadata and excludes unauthorized, deleted and disconnected events", async () => {
  const { t, ownerId, outsiderId, workspaceId, list } = await setup();
  await t.run(async ({ db }) => {
    for (const [publicId, userId, state, deleted] of [
      ["busy-only", ownerId, "active", false], ["other-user", outsiderId, "active", false],
      ["disconnected", ownerId, "disconnected", false], ["deleted", ownerId, "active", true],
    ] as const) {
      const connectionId = await db.insert("integrationConnections", { workspaceId, userId, provider: "outlook", publicId,
        accountId: publicId, state, metadataPolicy: "busy_only", scopeIds: [], ...recordVersion });
      await db.insert("calendarEvents", { workspaceId, connectionId, provider: "outlook", publicId,
        externalEventId: publicId, title: "Private title", startAt: ms("2028-03-11T23:30:00Z"),
        endAt: ms("2028-03-12T00:30:00Z"), timezone: "UTC", localDate: "2028-03-11", allDay: false,
        availability: "busy", lastSeenAt: 1, ...(deleted ? { deletedAt: 2 } : {}), ...recordVersion });
    }
  });
  const { events } = await list("2028-03-12");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ publicId: "busy-only", availability: "busy" });
  expect(events[0]).not.toHaveProperty("title");
  expect(events[0]).not.toHaveProperty("connectionId");
  const outsider = t.withIdentity({ subject: outsiderId });
  await expect(outsider.query(anyApi.calendar.list, { workspaceId, localDate: "2028-03-12", view: "day" }))
    .rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("Outlook titles require explicit minimal metadata consent and meetings follow the current workspace owner", async () => {
  const { t, ownerId, outsiderId, workspaceId, list } = await setup();
  const connectionId = await t.run(async ({ db }) => {
    const id = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId: ownerId,
      provider: "outlook", publicId: "prior-owner-calendar", accountId: "synthetic", state: "paused", scopeIds: ["scope"] });
    await db.insert("calendarEvents", { ...recordVersion, workspaceId, connectionId: id, provider: "outlook",
      publicId: "meeting", externalEventId: "event", title: "Synthetic meeting", startAt: ms("2028-03-12T10:00Z"),
      endAt: ms("2028-03-12T11:00Z"), timezone: "UTC", localDate: "2028-03-12", allDay: false, availability: "busy", lastSeenAt: 1 });
    return id;
  });
  const initial = await list("2028-03-12");
  expect(initial.events).toHaveLength(1);
  expect(initial.events[0]).not.toHaveProperty("title");
  await t.run(({ db }) => db.patch(connectionId, { metadataPolicy: "minimal" }));
  expect((await list("2028-03-12")).events[0]).toMatchObject({ title: "Synthetic meeting", connectionState: "paused" });
  await t.run(async ({ db }) => {
    const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId).eq("userId", ownerId)).unique();
    await db.patch(workspaceId, { ownerId: outsiderId });
    await db.patch(membership!._id, { role: "reader" });
    await db.insert("memberships", { ...recordVersion, workspaceId, userId: outsiderId, role: "owner", publicId: "new-owner" });
  });
  expect((await list("2028-03-12")).events).toEqual([]);
  const successor = t.withIdentity({ subject: outsiderId });
  expect((await successor.query(anyApi.calendar.list, { workspaceId, localDate: "2028-03-12", view: "day" })).events).toEqual([]);
});

test("time-block editing uses revisions and default move locks, without changing tasks or reminders", async () => {
  const { t, workspaceId, block, list } = await setup();
  const seeded = await t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "work", { deadline: { kind: "date", date: "2028-03-12" } }));
    const reminderId = await db.insert("reminders", { workspaceId, publicId: "remind", taskId, title: "Call",
      dueAt: ms("2028-03-12T14:00:00Z"), timezone: "UTC", priority: "none", state: "pending", ...recordVersion });
    return { taskId, reminderId };
  });
  const create = { kind: "block.create", publicId: "focus", taskPublicId: "work",
    startAt: ms("2028-03-12T12:00:00Z"), endAt: ms("2028-03-12T13:00:00Z") };
  const id = operationId();
  expect(await block(create, id)).toEqual(await block(create, id));
  await block({ kind: "block.move", publicId: "focus", expectedRevision: 1, startAt: ms("2028-03-12T15:00:00Z") });
  const resize = { kind: "block.resize", publicId: "focus", expectedRevision: 2,
    startAt: ms("2028-03-12T15:00:00Z"), endAt: ms("2028-03-12T17:00:00Z") };
  await expect(block({ ...resize, expectedRevision: 1 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(block(resize)).rejects.toThrow(/BLOCK_LOCKED/);
  expect((await list("2028-03-12")).blocks).toMatchObject([
    { publicId: "focus", startAt: ms("2028-03-12T15:00:00Z"), endAt: ms("2028-03-12T16:00:00Z"), locked: true },
  ]);
  await block({ kind: "block.unlock", publicId: "focus", expectedRevision: 2 });
  await block({ ...resize, expectedRevision: 3, lock: false });
  await block({ kind: "block.update", publicId: "focus", expectedRevision: 4, title: "Read" });
  expect((await list("2028-03-12")).blocks).toMatchObject([{ title: "Read", endAt: resize.endAt, locked: false }]);
  await block({ kind: "block.remove", publicId: "focus", expectedRevision: 5 });
  expect((await list("2028-03-12")).blocks).toEqual([]);
  await t.run(async ({ db }) => {
    expect(await db.get("tasks", seeded.taskId)).toMatchObject({ revision: 1, deadline: { kind: "date", date: "2028-03-12" } });
    expect(await db.get("reminders", seeded.reminderId)).toMatchObject({ revision: 1, dueAt: ms("2028-03-12T14:00:00Z") });
  });
});

test("removal retires the public block ID so stale edits cannot target a replacement", async () => {
  const { block } = await setup();
  const create = { kind: "block.create", publicId: "reservation", title: "Reservation",
    startAt: ms("2028-03-12T12:00:00Z"), endAt: ms("2028-03-12T13:00:00Z") };
  await block(create);
  await block({ kind: "block.remove", publicId: create.publicId, expectedRevision: 1 });
  await expect(block(create)).rejects.toThrow(/ALREADY_EXISTS/);
});

const elapsedAt = ms("2028-03-12T13:00Z");
const nextStart = ms("2028-03-13T01:00Z");
const continuation = { kind: "block.continue", publicId: "elapsed", expectedRevision: 1,
  nextPublicId: "next", startAt: nextStart };

async function setupElapsed() {
  vi.useFakeTimers({ toFake: ["Date"], now: elapsedAt - 3_600_000 });
  onTestFinished(() => { vi.useRealTimers(); });
  const calendar = await setup();
  const { t, workspaceId } = calendar;
  const ids = await t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "work", { deadline: { kind: "date", date: "2028-03-12" } }));
    const reminderId = await db.insert("reminders", { workspaceId, taskId, publicId: "reminder", title: "Read",
      dueAt: elapsedAt, timezone: "UTC", priority: "none", state: "pending", ...recordVersion });
    const planId = await db.insert("dayPlans", { workspaceId, publicId: "plan", localDate: "2028-03-12", timezone: "UTC",
      focusTaskIds: [taskId], source: "automation", ...recordVersion });
    const sourceId = await db.insert("timeBlocks", { workspaceId, taskId, planId, publicId: "elapsed", title: "Read chapter",
      startAt: ms("2028-03-12T12:30Z"), endAt: elapsedAt, timezone: "UTC", localDate: "2028-03-12",
      origin: "automation", locked: true, ...recordVersion });
    return { taskId, reminderId, planId, sourceId };
  });
  const history = () => t.run(async ({ db }) => Promise.all([
    db.get(ids.sourceId), db.get(ids.planId), db.get(ids.taskId), db.get(ids.reminderId),
  ]));
  vi.setSystemTime(elapsedAt);
  return { ...calendar, ...ids, history };
}

test("continuing an elapsed locked block preserves its history and records each requested placement once", async () => {
  const { t, taskId, block, list, history } = await setupElapsed();
  const before = await history();
  const command = { ...continuation, timezone: "America/Chicago" };
  const id = operationId();
  const receipt = await block(command, id);
  expect(receipt).toMatchObject({ targetPublicId: "next", revision: 1 });
  expect(await block(command, id)).toEqual(receipt);
  await expect(block({ ...command, nextPublicId: "other" }, id)).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await block({ ...continuation, nextPublicId: "second", startAt: elapsedAt + 60_000, lock: false });
  expect(await history()).toEqual(before);
  const { blocks } = await list("2028-03-12", "day", "America/Chicago");
  expect(blocks).toMatchObject([{ publicId: "elapsed" }, { publicId: "second", locked: false, timezone: "UTC" },
    { publicId: "next", taskId, taskPublicId: "work", title: "Read chapter", origin: "manual", locked: true,
      revision: 1, startAt: nextStart, endAt: ms("2028-03-13T01:30Z"), localDate: "2028-03-12", timezone: "America/Chicago" }]);
  await t.run(async ({ db }) => {
    const next = await db.query("timeBlocks").filter(q => q.eq(q.field("publicId"), "next")).unique();
    expect(next?.planId).toBeUndefined();
    expect(await db.get("activityEvents", receipt.activityEventId)).toMatchObject({ action: "block.continue",
      target: { kind: "time_block", id: next!._id }, targetPublicId: "next",
      reason: "Continued from block elapsed (2028-03-12T12:30:00.000Z) to 2028-03-13T01:00:00.000Z" });
    expect(await db.query("activityEvents").collect()).toHaveLength(2);
    expect(await db.query("operationReceipts").collect()).toHaveLength(2);
  });
});

test("continuation rejects stale revisions, unavailable slots, and live or retired target IDs atomically", async () => {
  const { t, block, history } = await setupElapsed();
  const before = await history();
  await block({ kind: "block.create", publicId: "reserved", title: "Meeting", startAt: nextStart, endAt: nextStart + 10_000 });
  await expect(block(continuation)).rejects.toThrow(/CALENDAR_CONFLICT/);
  await expect(block({ ...continuation, expectedRevision: 9 })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(block({ ...continuation, startAt: elapsedAt - 1 })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(block({ ...continuation, nextPublicId: " " })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(block({ ...continuation, nextPublicId: "elapsed" })).rejects.toThrow(/ALREADY_EXISTS/);
  await expect(block({ ...continuation, nextPublicId: "reserved" })).rejects.toThrow(/ALREADY_EXISTS/);
  await block({ kind: "block.remove", publicId: "reserved", expectedRevision: 1 });
  await expect(block({ ...continuation, nextPublicId: "reserved" })).rejects.toThrow(/ALREADY_EXISTS/);
  expect(await history()).toEqual(before);
  await t.run(async ({ db }) => {
    expect(await db.query("timeBlocks").collect()).toHaveLength(1);
    expect(await db.query("activityEvents").collect()).toHaveLength(2);
    expect(await db.query("operationReceipts").collect()).toHaveLength(2);
  });
});

test("continuation requires an ended source and an extant unfinished task in its workspace", async () => {
  const { t, workspaceId, ownerId, taskId, block } = await setupElapsed();
  vi.setSystemTime(elapsedAt - 1);
  await expect(block(continuation)).rejects.toThrow(/BLOCK_NOT_ELAPSED/);
  vi.setSystemTime(elapsedAt);
  await block({ kind: "block.create", publicId: "solo", title: "Solo", startAt: elapsedAt - 1_900_000, endAt: elapsedAt - 1_800_000 });
  await expect(block({ ...continuation, publicId: "solo" })).rejects.toThrow(/TASK_UNAVAILABLE/);
  for (const status of ["done", "archived"] as const) {
    await t.run(({ db }) => db.patch(taskId, { status }));
    await expect(block(continuation)).rejects.toThrow(/TASK_CLOSED/);
  }
  await t.run(async ({ db }) => {
    const other = await db.insert("workspaces", { ownerId, publicId: "other", name: "Other", ...recordVersion });
    await db.patch(taskId, { status: "ready", workspaceId: other });
  });
  await expect(block(continuation)).rejects.toThrow(/TASK_UNAVAILABLE/);
  await t.run(({ db }) => db.delete(taskId));
  await expect(block(continuation)).rejects.toThrow(/TASK_UNAVAILABLE/);
  const events = await t.run(({ db }) => db.query("activityEvents").collect());
  expect(events).toMatchObject([{ workspaceId, action: "block.create" }]);
});

test("elapsed task blocks reject moves and resizes, while explicit corrections and standalone moves still work", async () => {
  const { block } = await setupElapsed();
  const edits = { publicId: "elapsed", expectedRevision: 1, startAt: nextStart };
  await expect(block({ ...edits, kind: "block.move" })).rejects.toThrow(/BLOCK_ELAPSED/);
  await block({ kind: "block.unlock", publicId: "elapsed", expectedRevision: 1 });
  await expect(block({ ...edits, expectedRevision: 2, kind: "block.resize", endAt: nextStart + 10_000 })).rejects.toThrow(/BLOCK_ELAPSED/);
  await block({ kind: "block.update", publicId: "elapsed", expectedRevision: 2, title: "Correction" });
  await block({ kind: "block.remove", publicId: "elapsed", expectedRevision: 3 });
  await block({ kind: "block.create", publicId: "solo", title: "Solo", startAt: elapsedAt - 10_000, endAt: elapsedAt });
  expect(await block({ ...edits, publicId: "solo", kind: "block.move" })).toMatchObject({ targetPublicId: "solo", revision: 2 });
});

const east = {
  timezone: "America/New_York", workHours: [{ weekday: 6, startMinute: 60, endMinute: 300 }],
  breaks: [{ weekday: 6, startMinute: 180, endMinute: 210 }], bufferMinutes: 15,
  discretionaryMinutes: 30, lockManuallyMovedBlocks: true,
};

test("preferences reject a stale revision and preserve unrelated settings", async () => {
  const { t, ownerId, workspaceId, user, prefs } = await setup();
  expect(await user.query(anyApi.planning.getPreferences, { workspaceId })).toMatchObject({ revision: 0, timezone: "UTC" });
  const id = await t.run(({ db }) => db.insert("preferences", { workspaceId, userId: ownerId, publicId: "preference",
    timezone: "UTC", workHours: [], autonomyPolicy: { planApplication: "automatic", lockManuallyMovedBlocks: true },
    notificationSettings: { enabled: true, webPush: true, native: false }, importFilters: [{ provider: "linear" }], ...recordVersion }));
  await expect(prefs(east)).rejects.toThrow(/REVISION_CONFLICT/);
  await prefs({ ...east, lockManuallyMovedBlocks: false }, 1);
  expect(await user.query(anyApi.planning.getPreferences, { workspaceId })).toMatchObject({
    ...east, revision: 2, lockManuallyMovedBlocks: false,
  });
  expect(await t.run(({ db }) => db.get("preferences", id))).toMatchObject({
    autonomyPolicy: { planApplication: "automatic" }, notificationSettings: { enabled: true, webPush: true, native: false },
    importFilters: [{ provider: "linear" }],
  });
});

test("planner schedules against DST, buffers, deadlines, free events and capacity without editing tasks", async () => {
  const { t, ownerId, workspaceId, prefs, preview, applyPlan, list } = await setup();
  await prefs(east);
  const taskId = await t.run(async ({ db }) => {
    const first = await db.insert("tasks", taskRecord(workspaceId, "first", {
      priority: "urgent", estimateMinutes: 30, deadline: { kind: "instant", at: ms("2028-03-12T06:45:00Z") } }));
    await db.insert("tasks", taskRecord(workspaceId, "second", { estimateMinutes: 15 }));
    await db.insert("tasks", taskRecord(workspaceId, "overload", { estimateMinutes: 120 }));
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "account",
      accountId: "account", provider: "outlook", scopeIds: [], state: "active", ...recordVersion });
    for (const [publicId, availability, start, end] of [
      ["meeting", "busy", "2028-03-12T07:45:00Z", "2028-03-12T08:00:00Z"],
      ["free", "free", "2028-03-12T06:00:00Z", "2028-03-12T09:00:00Z"],
    ] as const) await db.insert("calendarEvents", { workspaceId, connectionId, provider: "outlook", publicId,
      externalEventId: publicId, startAt: ms(start), endAt: ms(end), timezone: "America/New_York", localDate: "2028-03-12",
      allDay: false, availability, lastSeenAt: 1, ...recordVersion });
    return first;
  });
  const draft = await preview("2028-03-12", ["second", "overload", "first"]);
  expect(draft.placements).toMatchObject([
    { taskPublicId: "first", startAt: ms("2028-03-12T06:00:00Z"), endAt: ms("2028-03-12T06:30:00Z") },
    { taskPublicId: "second", startAt: ms("2028-03-12T06:45:00Z"), endAt: ms("2028-03-12T07:00:00Z") },
  ]);
  expect(draft.unscheduled).toMatchObject([{ taskPublicId: "overload", reason: "capacity" }]);
  expect((await list("2028-03-12")).blocks).toEqual([]);
  const id = operationId();
  expect(await applyPlan(draft.publicId, 1, id)).toEqual(await applyPlan(draft.publicId, 1, id));
  expect((await list("2028-03-12")).blocks).toHaveLength(2);
  await t.run(async ({ db }) => {
    expect(await db.get("tasks", taskId)).toMatchObject({ revision: 1, deadline: { at: ms("2028-03-12T06:45:00Z") } });
    expect(await db.query("planRevisions").collect()).toMatchObject([{ state: "applied", revision: 2, appliedDayPlanRevision: 1 }]);
  });
});

test("apply rejects a preview when a meeting, block, or task changes and flags meeting overlaps on a saved plan", async () => {
  const { t, ownerId, workspaceId, user, prefs, preview, applyPlan, list } = await setup();
  await prefs(east);
  const { taskId, connectionId } = await t.run(async ({ db }) => ({
    taskId: await db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 30 })),
    connectionId: await db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "account",
      accountId: "account", provider: "outlook", scopeIds: [], state: "active", ...recordVersion }),
  }));
  const localDate = "2028-03-12";
  const draft = await preview(localDate, ["work"]);
  const insertMeeting = () => t.run(({ db }) => db.insert("calendarEvents", { workspaceId, connectionId,
    provider: "outlook", publicId: "meeting", externalEventId: "meeting", startAt: ms("2028-03-12T06:00:00Z"),
    endAt: ms("2028-03-12T06:30:00Z"), timezone: "America/New_York", localDate, allDay: false,
    availability: "busy", lastSeenAt: 1, ...recordVersion }));
  const meeting = await insertMeeting();
  await expect(applyPlan(draft.publicId)).rejects.toThrow(/PLAN_CONTEXT_CHANGED/);
  expect((await list(localDate)).blocks).toEqual([]);
  const updated = await preview(localDate, ["work"]);
  await t.run(({ db }) => db.patch("tasks", taskId, { estimateMinutes: 15, revision: 2 }));
  await expect(applyPlan(updated.publicId)).rejects.toThrow(/PLAN_CONTEXT_CHANGED/);
  await t.run(({ db }) => db.delete("calendarEvents", meeting));
  const final = await preview(localDate, ["work"]);
  await applyPlan(final.publicId);
  await insertMeeting();
  const dayPlan = await user.query(anyApi.planning.getDayPlan, { workspaceId, localDate });
  expect(dayPlan.needsReplan).toBe(true);
  const today = await user.query(anyApi.agenda.today, { workspaceId, localDate, timezone: "America/New_York",
    asOf: ms("2028-03-12T06:10:00Z") });
  expect(today.needsReplan).toBe(true);
  expect((await list(localDate)).events).toHaveLength(1);
});

test("preview explains past deadlines, inactive tasks and missing estimates and replays the original summary", async () => {
  const { t, workspaceId, user, prefs } = await setup();
  await prefs(east);
  const archived = await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "already-due", {
      deadline: { kind: "date", date: "2028-03-11" }, estimateMinutes: 45 }));
    await db.insert("tasks", taskRecord(workspaceId, "unknown"));
    return db.insert("tasks", taskRecord(workspaceId, "archived", { status: "archived", estimateMinutes: 20 }));
  });
  const args = { workspaceId, operationId: operationId(), localDate: "2028-03-12",
    taskPublicIds: ["archived", "unknown", "already-due"], expectedDayPlanRevision: null };
  const draft = await user.mutation(anyApi.planning.preview, args);
  expect(draft.unscheduled).toEqual([
    { taskPublicId: "already-due", reason: "deadline", remainingMinutes: 45 },
    { taskPublicId: "archived", reason: "inactive", remainingMinutes: 20 },
    { taskPublicId: "unknown", reason: "missing_estimate" },
  ]);
  expect(draft.reviewedTasks).toEqual(args.taskPublicIds.map(publicId => ({ publicId, title: publicId, revision: 1 })));
  await t.run(({ db }) => db.patch("tasks", archived, {
    title: "Updated estimate", status: "ready", estimateMinutes: 40, revision: 2,
  }));
  expect(await user.mutation(anyApi.planning.preview, args)).toEqual(draft);
  const refreshed = await user.mutation(anyApi.planning.preview, { ...args, operationId: operationId() });
  expect(refreshed.reviewedTasks[0]).toEqual({ publicId: "archived", title: "Updated estimate", revision: 2 });
});

test("replaying an older preview without reviewed task versions preserves its original response", async () => {
  const { t, workspaceId, user, prefs } = await setup();
  await prefs(east);
  const task = await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "report")));
  const args = { workspaceId, operationId: operationId(), localDate: "2028-03-12",
    taskPublicIds: ["report"], expectedDayPlanRevision: null };
  const draft = await user.mutation(anyApi.planning.preview, args);
  const legacySummary = { placements: draft.placements, unscheduled: draft.unscheduled };
  await t.run(async ({ db }) => {
    const saved = await db.query("planRevisions").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", draft.publicId)).unique();
    if (!saved) throw new Error("Missing test preview");
    await db.patch("planRevisions", saved._id, { previewSummary: legacySummary });
    await db.patch("tasks", task, { title: "Later title", revision: 2 });
  });
  const replay = await user.mutation(anyApi.planning.preview, args);
  expect(replay).toMatchObject({ publicId: draft.publicId, ...legacySummary });
  expect(replay).not.toHaveProperty("reviewedTasks");
});

test("a spring-forward gap contributes zero work minutes", async () => {
  const { t, workspaceId, prefs, preview } = await setup();
  const workHours = [{ weekday: 6, startMinute: 135, endMinute: 150 }];
  await prefs({ ...east, workHours, breaks: [], bufferMinutes: 0, discretionaryMinutes: 0 });
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 10 })));
  const skipped = await preview("2028-03-12", ["work"]);
  expect(skipped.placements).toEqual([]);
  expect(skipped.unscheduled).toEqual([{ taskPublicId: "work", reason: "capacity", remainingMinutes: 10 }]);
  await prefs({ ...east, workHours: [{ weekday: 6, startMinute: 135, endMinute: 210 }], breaks: [],
    bufferMinutes: 0, discretionaryMinutes: 0 }, 1);
  const resumed = await preview("2028-03-12", ["work"]);
  expect(resumed.placements).toMatchObject([{ startAt: ms("2028-03-12T07:00:00Z"), endAt: ms("2028-03-12T07:10:00Z") }]);
});

test("a fall-back work window includes both occurrences of the repeated hour", async () => {
  const { t, workspaceId, prefs, preview } = await setup();
  await prefs({ ...east, workHours: [{ weekday: 6, startMinute: 60, endMinute: 120 }], breaks: [],
    bufferMinutes: 0, discretionaryMinutes: 0 });
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "long", { estimateMinutes: 100 })));
  const draft = await preview("2028-11-05", ["long"]);
  expect(draft.placements).toMatchObject([{ startAt: ms("2028-11-05T05:00:00Z"), endAt: ms("2028-11-05T06:40:00Z") }]);
});

async function dayWithRoutineReservation(options: { manual?: boolean; endHour?: number } = {}) {
  const f = await setup();
  const date = "2028-03-12";
  const hour = (n: number) => ms(date + "T00:00Z") + n * 3_600_000;
  await f.prefs({ timezone: "UTC", workHours: [{ weekday: 6, startMinute: 540, endMinute: (options.endHour ?? 11) * 60 }],
    breaks: [], bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true });
  const { routine, urgent, reminder } = await f.t.run(async ({ db }) => {
    const routine = await db.insert("tasks", taskRecord(f.workspaceId, "routine", {
      estimateMinutes: 60, priority: "low", deadline: { kind: "date", date } }));
    const urgent = await db.insert("tasks", taskRecord(f.workspaceId, "urgent", {
      estimateMinutes: 60, priority: "urgent", deadline: { kind: "instant", at: hour(10) } }));
    const reminder = await db.insert("reminders", { ...recordVersion, workspaceId: f.workspaceId, publicId: "routine-alarm",
      taskId: routine, title: "Independent reminder", priority: "normal", state: "pending", timezone: "UTC",
      dueAt: hour(9) + 15 * 60_000, nextTriggerAt: hour(9) + 15 * 60_000 });
    return { routine, urgent, reminder };
  });
  if (options.manual) await f.block({ kind: "block.create", publicId: "hand-placed", taskPublicId: "routine",
    startAt: hour(9), endAt: hour(10), locked: false });
  const original = await f.preview(date, ["routine"]);
  await f.applyPlan(original.publicId);
  const rows = async () => (await f.list(date)).blocks;
  const [saved] = await rows();
  expect(saved).toMatchObject({ taskPublicId: "routine", startAt: hour(9), endAt: hour(10), locked: false });
  const commitments = () => f.t.run(({ db }) => Promise.all([
    db.get("tasks", routine), db.get("tasks", urgent), db.get("reminders", reminder),
  ]));
  return { ...f, date, hour, saved, rows, commitments };
}

test("replanning previews and applies a simultaneous move and add to meet an urgent deadline", async () => {
  const { t, preview, applyPlan, date, hour, saved, rows, commitments } = await dayWithRoutineReservation();
  const originalCommitments = await commitments();
  const originalBlock = await t.run(({ db }) => db.query("timeBlocks").unique());
  const draft = await preview(date, ["routine", "urgent"], 1);
  expect(await rows()).toEqual([saved]);
  expect(draft.unscheduled).toEqual([]);
  expect(draft.placements).toEqual(expect.arrayContaining([
    { taskPublicId: "urgent", action: "add", startAt: hour(9), endAt: hour(10) },
    { taskPublicId: "routine", action: "move", blockPublicId: saved.publicId, previousStartAt: hour(9),
      previousEndAt: hour(10), startAt: hour(10), endAt: hour(11) },
  ]));
  expect(draft.placements).toHaveLength(2);
  await applyPlan(draft.publicId);
  expect(await rows()).toMatchObject([
    { taskPublicId: "urgent", revision: 1, startAt: hour(9), endAt: hour(10) },
    { taskPublicId: "routine", publicId: saved.publicId, revision: 2, startAt: hour(10), endAt: hour(11) },
  ]);
  expect(await t.run(({ db }) => db.get("timeBlocks", originalBlock!._id))).toMatchObject({
    publicId: saved.publicId, startAt: hour(10), endAt: hour(11),
  });
  expect(await commitments()).toEqual(originalCommitments);
});

test("retrying an owner preview keeps the reviewed source time after the block is moved", async () => {
  const { user, workspaceId, block, date, hour, saved, applyPlan } = await dayWithRoutineReservation();
  const args = { workspaceId, operationId: operationId(), localDate: date, taskPublicIds: ["routine", "urgent"],
    expectedDayPlanRevision: 1 };
  const draft = await user.mutation(anyApi.planning.preview, args);
  await block({ kind: "block.move", publicId: saved.publicId, expectedRevision: saved.revision, startAt: hour(12) });
  const replay = await user.mutation(anyApi.planning.preview, args);
  expect(replay).toEqual(draft);
  expect(replay.placements).toContainEqual({ taskPublicId: "routine", action: "move", blockPublicId: saved.publicId,
    previousStartAt: hour(9), previousEndAt: hour(10), startAt: hour(10), endAt: hour(11) });
  await expect(applyPlan(replay.publicId)).rejects.toThrow("PLAN_CONTEXT_CHANGED");
});

test.each(["fits", "deadline", "reserve", "buffer", "break"] as const)(
  "an increased estimate keeps its saved hour and checks the remaining half hour: %s", async constraint => {
    const { user, workspaceId, date, hour, saved, rows, commitments, prefs, preview, applyPlan } = await dayWithRoutineReservation();
    await prefs({ timezone: "UTC", workHours: [
      { weekday: 6, startMinute: 540, endMinute: 600 },
      { weekday: 6, startMinute: 605, endMinute: 635 },
    ], breaks: constraint === "break" ? [{ weekday: 6, startMinute: 570, endMinute: 580 }] : [],
    bufferMinutes: constraint === "buffer" ? 10 : 0, discretionaryMinutes: constraint === "reserve" ? 10 : 0,
    lockManuallyMovedBlocks: true }, 1);
    await user.mutation(anyApi.tasks.apply, { workspaceId, operationId: operationId(), command: {
      kind: "task.update", publicId: "routine", expectedRevision: 1, patch: { estimateMinutes: 90,
        ...(constraint === "deadline" && { deadline: { kind: "instant", at: hour(10.5) } }) },
    } });
    const before = await commitments();
    const draft = await preview(date, ["routine"], 2);
    expect(await rows()).toEqual([saved]);
    if (constraint === "fits") {
      expect(draft.unscheduled).toEqual([]);
      expect(draft.placements).toEqual([{ action: "add", taskPublicId: "routine",
        startAt: hour(10) + 5 * 60_000, endAt: hour(10) + 35 * 60_000 }]);
      await applyPlan(draft.publicId);
      const after = await rows();
      expect(after).toHaveLength(2);
      expect(after[0]).toEqual(saved);
      expect(after[1]).toMatchObject({ taskPublicId: "routine", revision: 1,
        startAt: draft.placements[0].startAt, endAt: draft.placements[0].endAt });
      const repeat = await preview(date, ["routine"], 3);
      expect(repeat).toMatchObject({ placements: [], unscheduled: [] });
    } else {
      expect(draft.placements).toEqual([]);
      expect(draft.unscheduled).toEqual([{ taskPublicId: "routine",
        reason: constraint === "deadline" ? "deadline" : "capacity", remainingMinutes: 30 }]);
    }
    expect(await commitments()).toEqual(before);
  },
);

test("replanning preserves a partial reservation without suppressing an independent move", async () => {
  const { t, workspaceId, date, hour, preview, applyPlan, prefs, rows, saved } = await dayWithRoutineReservation();
  const splitHours = (morningEnd: number) => ({
    timezone: "UTC",
    workHours: [{ weekday: 6, startMinute: 540, endMinute: morningEnd * 60 },
      { weekday: 6, startMinute: 840, endMinute: 900 }],
    breaks: [], bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
  });
  await prefs(splitHours(10), 1);
  const partialId = await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "partial", { estimateMinutes: 60 })));
  const initial = await preview(date, ["partial"], 1);
  await applyPlan(initial.publicId);
  const before = await rows();
  const afternoon = before[1];
  expect(afternoon).toMatchObject({ taskPublicId: "partial", startAt: hour(14), endAt: hour(15) });
  // The afternoon task grows beyond the available slot. Its saved hour still counts.
  await t.run(({ db }) => db.patch(partialId, { estimateMinutes: 120, revision: 2 }));
  await prefs(splitHours(11), 2);
  const draft = await preview(date, ["partial", "routine", "urgent"], 2);
  expect(draft.unscheduled).toEqual([{ taskPublicId: "partial", reason: "capacity", remainingMinutes: 60 }]);
  expect(await rows()).toEqual(before);
  await applyPlan(draft.publicId);
  const after = await rows();
  expect(after).toMatchObject([
    { taskPublicId: "urgent", startAt: hour(9), endAt: hour(10) },
    { taskPublicId: "routine", publicId: saved.publicId, startAt: hour(10), endAt: hour(11) },
    afternoon,
  ]);
  expect(after[2]).toEqual(afternoon);
});

test.each(["locked", "manual", "unselected", "no room to move"] as const)(
  "replanning preserves an existing reservation when it is %s", async kind => {
    const { preview, applyPlan, block, saved, date, rows } = await dayWithRoutineReservation({
      manual: kind === "manual", endHour: kind === "no room to move" ? 10 : 11,
    });
    if (kind === "locked") await block({ kind: "block.lock", publicId: saved.publicId, expectedRevision: saved.revision });
    const before = await rows();
    const selected = kind === "unselected" ? ["urgent"] : ["urgent", "routine"];
    const draft = await preview(date, selected, kind === "locked" ? 2 : 1);
    expect(draft.placements).toEqual([]);
    expect(draft.unscheduled).toMatchObject([{ taskPublicId: "urgent", remainingMinutes: 60 }]);
    await applyPlan(draft.publicId);
    expect(await rows()).toEqual(before);
  },
);

test("replanning leaves a manually locked reservation in place and moves it after explicit unlock", async () => {
  const { t, ownerId, workspaceId, user, prefs, preview, applyPlan, list, block } = await setup();
  await prefs(east);
  const connectionId = await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 30 }));
    return db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "account",
      accountId: "account", provider: "outlook", scopeIds: [], state: "active", ...recordVersion });
  });
  const localDate = "2028-03-12";
  const original = await preview(localDate, ["work"]);
  await applyPlan(original.publicId);
  const [saved] = (await list(localDate)).blocks;
  await t.run(({ db }) => db.insert("calendarEvents", { workspaceId, connectionId,
    provider: "outlook", publicId: "meeting", externalEventId: "meeting", startAt: saved.startAt, endAt: saved.endAt,
    timezone: "America/New_York", localDate, allDay: false, availability: "busy", lastSeenAt: 1, ...recordVersion }));
  const stale = await preview(localDate, ["work"], 1);
  expect(stale.placements).toMatchObject([{ action: "move", blockPublicId: saved.publicId }]);
  await block({ kind: "block.lock", publicId: saved.publicId, expectedRevision: 1 });
  await expect(applyPlan(stale.publicId)).rejects.toThrow(/PLAN_CONTEXT_CHANGED/);
  const locked = await preview(localDate, ["work"], 2);
  expect(locked.placements).toEqual([]);
  await applyPlan(locked.publicId);
  expect((await list(localDate)).blocks).toMatchObject([{ publicId: saved.publicId, startAt: saved.startAt, locked: true }]);
  await block({ kind: "block.unlock", publicId: saved.publicId, expectedRevision: 2 });
  const draft = await preview(localDate, ["work"], 4);
  await applyPlan(draft.publicId);
  expect((await list(localDate)).blocks).toMatchObject([{ publicId: saved.publicId, startAt: ms("2028-03-12T07:30:00Z"), locked: false }]);
  expect(await user.query(anyApi.planning.getDayPlan, { workspaceId, localDate })).toMatchObject({ needsReplan: false });
});

test("live placement checks reject overlaps, and stale or expired plans cannot add blocks", async () => {
  const { t, workspaceId, user, prefs, preview, applyPlan, list, block } = await setup();
  await prefs(east);
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 30 })));
  const localDate = "2028-03-12";
  const draft = await preview(localDate, ["work"]);
  const { startAt, endAt } = draft.placements[0];
  await block({ kind: "block.create", title: "Reservation", publicId: "reservation", startAt, endAt });
  const placement = await user.query(anyApi.calendar.checkPlacement, { workspaceId, startAt, endAt });
  expect(placement.conflicts).toMatchObject([{ kind: "block", publicId: "reservation" }]);
  await expect(block({ kind: "block.create", title: "Other", publicId: "other", startAt, endAt })).rejects.toThrow(/CALENDAR_CONFLICT/);
  await expect(applyPlan(draft.publicId)).rejects.toThrow(/PLAN_CONTEXT_CHANGED/);
  const updated = await preview(localDate, ["work"]);
  await t.run(async ({ db }) => {
    const row = await db.query("planRevisions").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", updated.publicId)).unique();
    await db.patch("planRevisions", row!._id, { expiresAt: 1 });
  });
  await expect(applyPlan(updated.publicId)).rejects.toThrow(/PLAN_EXPIRED/);
  expect((await list(localDate)).blocks.map((value: { publicId: string }) => value.publicId)).toEqual(["reservation"]);
});

test("migrated calendar intervals support empty day and week queries between crowded dates", async () => {
  const { t, ownerId, workspaceId, prefs, preview, list } = await setup();
  await prefs(east);
  const connectionId = await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "work", { estimateMinutes: 30 }));
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId, publicId: "account",
      accountId: "account", provider: "outlook", scopeIds: [], state: "active", ...recordVersion });
    for (const localDate of ["2028-03-11", "2028-03-20"]) {
      const startAt = ms(`${localDate}T12:00:00Z`);
      for (let index = 0; index < 1025; index++) {
        const publicId = `${localDate}-${index}`;
        await db.insert("timeBlocks", { workspaceId, publicId, title: publicId, startAt, endAt: startAt + 3_600_000,
          timezone: "UTC", localDate, locked: true, origin: "manual", ...recordVersion });
        await db.insert("calendarEvents", { workspaceId, connectionId, provider: "outlook", publicId,
          externalEventId: publicId, startAt, endAt: startAt + 3_600_000, timezone: "UTC", localDate,
          allDay: false, availability: "busy", lastSeenAt: 1, ...recordVersion });
      }
    }
    return connectionId;
  });
  while ((await t.mutation(anyApi.calendar.backfillOverlapIndex, {})).updated > 0) {
    // Each mutation commits one bounded batch.
  }
  expect(await list("2028-03-12")).toMatchObject({ events: [], blocks: [] });
  expect(await list("2028-03-12", "week")).toMatchObject({ events: [], blocks: [] });
  expect((await preview("2028-03-12", ["work"])).placements).toHaveLength(1);

  const start = ms("2028-03-12T00:00:00Z");
  const end = ms("2028-03-13T00:00:00Z");
  await t.run(async ({ db }) => {
    for (const [publicId, startAt, endAt] of [
      ["long", ms("2000-01-01T00:00:00Z"), ms("2120-01-01T00:00:00Z")],
      ["ends at start", start - 1, start],
      ["starts at end", end, end + 1],
      ["crosses start", start - 0.5, start + 0.5],
      ["crosses end", end - 0.5, end + 0.5],
    ] as const) {
      await db.insert("calendarEvents", { workspaceId, connectionId, provider: "outlook", publicId,
        externalEventId: publicId, startAt, endAt, timezone: "UTC", localDate: "2028-03-12",
        allDay: false, availability: "busy", lastSeenAt: 1, ...recordVersion });
    }
  });
  const expected = [{ publicId: "long" }, { publicId: "crosses start" }, { publicId: "crosses end" }];
  expect((await list("2028-03-12")).events).toMatchObject(expected);
  expect(await t.mutation(anyApi.calendar.backfillOverlapIndex, {})).toEqual({ updated: 5 });
  expect((await list("2028-03-12")).events).toMatchObject(expected);
}, 30_000);
