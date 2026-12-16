import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { addLocalDays, zonedClock } from "../convex/model/calendarTime";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const day = 86_400_000;
const timezone = "America/Chicago";
const auth = { workspacePublicId: "board", tokenHash: "d".repeat(64) };
const op = (reason = "Owner asked in chat") => ({ reason, operationId: crypto.randomUUID() });

/**
 * A fixture shaped like ERD-2834: a card imported from Klaxon 1 whose deadline is its creation instant with no time zone,
 * mirrored from a Linear issue that has no due date. Beside it, a deadline set in Klaxon, an imported placeholder with no
 * Linear link, and a card with a locked block.
 */
async function setup(mode: "automatic" | "review" = "automatic") {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agentBoard.ts": () => import("../convex/agentBoard"),
    "../convex/agentHistory.ts": () => import("../convex/agentHistory"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/activity.ts": () => import("../convex/activity"),
  } });
  const now = Date.now();
  const clock = zonedClock(timezone);
  const today = clock.date(now);
  const tuesday = addLocalDays(today, 2);
  const created = now - 18 * day;
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, auth.workspacePublicId);
    const { ownerId } = (await db.get("workspaces", workspaceId))!;
    await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, publicId: "dot", label: "Dot",
      scopes: ["planning:read", "planning:apply", "tasks:read", "tasks:write", "activity:undo"], tokenHash: auth.tokenHash,
      expiresAt: now + 600_000, ...recordVersion });
    await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "policy", ...recordVersion, timezone,
      workHours: [], breaks: [], bufferMinutes: 0,
      autonomyPolicy: { planApplication: mode, lockManuallyMovedBlocks: true, discretionaryMinutes: 0 },
      notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [] });
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId, userId: ownerId,
      provider: "linear", publicId: "linear", state: "active", accountId: "linear-user", scopeIds: ["team"],
      requestedScopes: ["read"], grantedScopes: ["read"], metadataPolicy: "minimal" });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "fixture", sealed: "fixture" });
    await db.patch(connectionId, { secretRef });
    const erd = await db.insert("tasks", taskRecord(workspaceId, "erd-2834", { title: "ERD-2834 calibration export",
      createdAt: created, updatedAt: created, source: { kind: "legacy", source: "linear", externalId: "ERD-2834" },
      deadline: { kind: "instant", at: created } }));
    await db.insert("externalLinks", { workspaceId, publicId: "erd-link", taskId: erd, provider: "linear", connectionId,
      externalObjectId: "issue-0001", canonicalUrl: "https://linear.app/erd/issue/ERD-2834", label: "ERD-2834",
      relationship: "managed_mirror", cached: { title: "Calibration export", status: "Todo", priority: "Medium" },
      refreshedAt: now - 3_600_000, ...recordVersion });
    await db.insert("tasks", taskRecord(workspaceId, "real-deadline", { plannedDate: today,
      deadline: { kind: "instant", at: now + 3 * day, timezone } }));
    await db.insert("tasks", taskRecord(workspaceId, "unlinked-import", { createdAt: created,
      source: { kind: "legacy", source: "manual" }, deadline: { kind: "instant", at: created } }));
    const locked = await db.insert("tasks", taskRecord(workspaceId, "locked", { plannedDate: today }));
    await db.insert("timeBlocks", { workspaceId, publicId: "locked-block", taskId: locked, startAt: now + day,
      endAt: now + day + 3_600_000, localDate: addLocalDays(today, 1), timezone, origin: "manual", locked: true,
      ...recordVersion } as never);
    return { workspaceId, ownerId, erd };
  });
  const owner = t.withIdentity({ subject: ids.ownerId });
  const board = (from?: string) => t.query(anyApi.agentBoard.get, { ...auth, ...(from && { from }) });
  const place = (publicId: string, expectedRevision: number, plannedDate: string | null) =>
    t.mutation(anyApi.agentBoard.setPlannedDate, { ...auth, publicId, expectedRevision, plannedDate, ...op() });
  const preview = (publicId: string) => t.query(anyApi.agentBoard.previewDeadline, { ...auth, publicId });
  /** Dot's only general task write: deadlines it did not set stay protected whatever the autonomy mode. */
  const agentUpdate = (publicId: string, expectedRevision: number, patch: Record<string, unknown>) =>
    t.mutation(anyApi.agentTasks.update, { ...auth, publicId, expectedRevision, patch, ...op() });
  /** The owner's own edit in the app, as the task details page sends it. */
  const ownerEdit = (publicId: string, expectedRevision: number, patch: Record<string, unknown>) =>
    owner.mutation(anyApi.tasks.apply, { workspaceId: ids.workspaceId, operationId: crypto.randomUUID(),
      command: { kind: "task.update", publicId, expectedRevision, patch } });
  const ownerUndo = async (expectedRevision: number) => {
    const event = await t.run(async ({ db }) => (await db.query("activityEvents").collect()).at(-1)!);
    return owner.mutation(anyApi.activity.undo, { workspaceId: ids.workspaceId, eventId: event._id, expectedRevision,
      operationId: crypto.randomUUID() });
  };
  const undo = (eventPublicId: string, expectedRevision: number) => t.mutation(anyApi.agentHistory.undo,
    { ...auth, eventPublicId, expectedRevision, ...op("Owner asked to undo") });
  const appBoard = (from = today) => owner.query(anyApi.agenda.board, { workspaceId: ids.workspaceId, from, days: 7,
    today: { localDate: clock.date(Date.now()), timezone } });
  const task = () => t.run(({ db }) => db.get("tasks", ids.erd));
  const counts = () => t.run(async ({ db }) => ({ tasks: (await db.query("tasks").collect()).length,
    blocks: (await db.query("timeBlocks").collect()).length, events: (await db.query("calendarEvents").collect()).length }));
  type Column = { localDate: string; cards: { publicId: string }[] };
  const columnsOf = (publicId: string, columns: Column[]) =>
    columns.filter(column => column.cards.some(card => card.publicId === publicId)).map(column => column.localDate);
  const appColumnsOf = async (publicId: string) => (await appBoard()).columns
    .filter((column: { tasks: { publicId: string }[] }) => column.tasks.some(row => row.publicId === publicId))
    .map((column: { localDate: string }) => column.localDate);
  return { t, ids, now, today, tuesday, created, board, place, preview, agentUpdate, ownerEdit, ownerUndo, undo, appBoard, appColumnsOf, columnsOf, task, counts };
}

test("unfinished cards roll to Today once at local midnight and stay there through completion and undo", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-16T05:59:00Z")); // December 15 in Chicago.
    const f = await setup();
    const yesterday = f.today;
    const today = addLocalDays(yesterday, 1);
    const deadline = { kind: "date", date: yesterday } as const;
    const { workspaceId } = f.ids;
    await f.t.run(async ({ db }) => {
      await db.insert("tasks", taskRecord(workspaceId, "unfinished", { plannedDate: yesterday, status: "in_progress" }));
      await db.insert("tasks", taskRecord(workspaceId, "overdue", { plannedDate: yesterday, status: "waiting",
        deadline, followUpDate: today }));
      await db.insert("tasks", taskRecord(workspaceId, "finished", { plannedDate: yesterday, status: "done" }));
    });
    const before = await f.counts();
    const check = async (id: string, date: string, status: string) => {
      const { columns } = await f.appBoard(yesterday);
      const matches = columns.flatMap((column: { localDate: string; tasks: { publicId: string }[] }) =>
        column.tasks.filter(row => row.publicId === id).map(row => ({ date: column.localDate, ...row })));
      expect(matches).toEqual([expect.objectContaining({ date, status, plannedDate: yesterday })]);
      expect(f.columnsOf(id, (await f.board(yesterday)).columns)).toEqual([date]);
      return matches[0];
    };
    await check("unfinished", yesterday, "in_progress");
    vi.setSystemTime(new Date("2026-12-16T06:00:00Z"));
    expect(await check("unfinished", today, "in_progress")).toMatchObject({ carry: "earlier", revision: 1 });
    expect(await check("overdue", today, "waiting")).toMatchObject({ carry: "due", deadline, followUpDate: today });
    await check("finished", yesterday, "done");
    expect(await f.counts()).toEqual(before);
    await f.ownerEdit("unfinished", 1, { status: "done" });
    expect(await check("unfinished", today, "done")).not.toHaveProperty("carry");
    expect((await f.board()).columns[0].cards).toContainEqual(expect.objectContaining({
      publicId: "unfinished", inColumnBecause: "completed_from_plan", plannedDate: yesterday,
    }));
    await f.ownerUndo(2);
    expect(await check("unfinished", today, "in_progress")).toMatchObject({ carry: "earlier", revision: 3 });
  } finally {
    vi.useRealTimers();
  }
});

test("Backlog completions appear once on the workspace day, preserving plans and deadlines through undo", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2027-02-25T05:30:00Z")); // Still Feb 24 in Chicago.
    const f = await setup();
    expect(f.today).toBe("2027-02-24");
    const { workspaceId, ownerId } = f.ids;
    const deadline = { kind: "date", date: f.tuesday } as const;
    await f.t.run(async ({ db }) => {
      await db.insert("tasks", taskRecord(workspaceId, "inbox", { status: "inbox" }));
      await db.insert("tasks", taskRecord(workspaceId, "waiting", { status: "waiting", plannedDate: f.tuesday, deadline }));
    });
    const before = await f.counts();
    await f.ownerEdit("inbox", 1, { status: "done" });
    await f.agentUpdate("waiting", 1, { status: "done" });
    const { columns } = await f.board();
    for (const id of ["inbox", "waiting"]) {
      expect(await f.appColumnsOf(id)).toEqual([f.today]);
      expect(f.columnsOf(id, columns)).toEqual([f.today]);
      expect(columns[0].cards).toContainEqual(expect.objectContaining({
        publicId: id, status: "done", inColumnBecause: "completed_from_backlog",
      }));
    }
    const owner = f.t.withIdentity({ subject: ownerId });
    const completed = async () => (await owner.query(anyApi.agenda.today,
      { workspaceId, localDate: f.today, timezone, asOf: f.now })).completed.items;
    const rows = await completed();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ publicId: "inbox", status: "done" });
    expect(rows[0].plannedDate).toBeUndefined();
    expect(rows[1]).toMatchObject({ publicId: "waiting", status: "done", plannedDate: f.tuesday, deadline });
    expect(await f.counts()).toEqual(before);
    await owner.mutation(anyApi.tasks.apply, { workspaceId, operationId: crypto.randomUUID(),
      command: { kind: "task.reopen", publicId: "waiting", expectedRevision: 2 } });
    expect(await f.appColumnsOf("waiting")).toEqual([f.tuesday]);
    expect(await completed()).toHaveLength(1);
    await f.ownerUndo(3);
    expect(await f.appColumnsOf("waiting")).toEqual([f.today]);
    await f.ownerEdit("waiting", 4, { title: "Updated", plannedDate: f.tuesday });
    expect(await f.appColumnsOf("waiting")).toEqual([f.today]);
    await f.ownerEdit("waiting", 5, { plannedDate: addLocalDays(f.today, 1) });
    expect(await f.appColumnsOf("waiting")).toEqual([addLocalDays(f.today, 1)]);
    await f.ownerUndo(6);
    expect(await f.appColumnsOf("waiting")).toEqual([f.today]);
  } finally {
    vi.useRealTimers();
  }
});

test("undo returns work to Backlog, normal completions keep their plan and repeats keep their cadence", async () => {
  const f = await setup();
  const { workspaceId } = f.ids;
  const id = await f.t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "planned", { plannedDate: f.tuesday }));
    await db.insert("tasks", taskRecord(workspaceId, "discovered", { status: "inbox", tracksPullRequest: true }));
    await db.insert("tasks", taskRecord(workspaceId, "repeat", { status: "waiting", plannedDate: f.tuesday, repeat: "daily" }));
    return db.insert("tasks", taskRecord(workspaceId, "backlog", { status: "inbox" }));
  });
  await f.ownerEdit("backlog", 1, { status: "done" });
  await f.ownerUndo(2);
  const restored = await f.t.run(({ db }) => db.get(id));
  expect(restored?.status).toBe("inbox");
  expect(restored?.backlogCompletedOn).toBeUndefined();
  expect(await f.appColumnsOf("backlog")).toEqual([]);
  for (const name of ["planned", "discovered", "repeat"]) await f.ownerEdit(name, 1, { status: "done" });
  expect(await f.appColumnsOf("planned")).toEqual([f.tuesday]);
  expect(await f.appColumnsOf("discovered")).toEqual([]);
  expect(await f.appColumnsOf("repeat")).toEqual([f.today]);
  const tasks = await f.t.run(({ db }) => db.query("tasks").collect());
  const next = tasks.find(row => row.publicId === "repeat")!.repeatSuccessorPublicId;
  expect(tasks.find(row => row.publicId === next)).toMatchObject({ status: "ready", plannedDate: addLocalDays(f.tuesday, 1) });
});

test("ERD-2834: Dot places the card on Tuesday and suggests the fix; the owner clears the deadline; both boards agree", async () => {
  const f = await setup();
  const before = await f.counts();
  const original = (await f.task())!;

  // The board says why the card is in Today: its imported deadline has passed.
  const first = await f.board();
  expect(first).toMatchObject({ timezone, today: f.today, from: f.today });
  expect(first.columns).toHaveLength(7);
  const todayColumn = first.columns[0];
  expect(todayColumn).toMatchObject({ localDate: f.today, isToday: true });
  expect(todayColumn.cards.find((card: { publicId: string }) => card.publicId === "erd-2834")).toMatchObject({
    revision: 1, inColumnBecause: "overdue_or_due_today", deadlineSource: "legacy_import",
    deadlineSignals: ["imported_without_time_zone", "equals_creation_time"], conflicts: ["deadline_passed"],
    reference: { provider: "linear", label: "ERD-2834" }, position: expect.any(Number) });
  expect(f.columnsOf("erd-2834", first.columns)).toEqual([f.today]);
  expect(await f.appColumnsOf("erd-2834")).toEqual([f.today]);

  // Placing works on its own, never touches the deadline, and says the card still shows in Today because of it.
  const placed = await f.place("erd-2834", 1, f.tuesday);
  expect(placed).toMatchObject({ publicId: "erd-2834", revision: 2, activityEventPublicId: expect.any(String),
    board: { plannedDate: f.tuesday, showsInToday: false, conflicts: ["deadline_passed", "deadline_before_planned_date"], timeBlocks: [] } });
  expect(placed.board).not.toHaveProperty("todayBecause");
  expect((await f.task())!.deadline).toEqual(original.deadline);
  // It shows once, on Tuesday, still flagged overdue there.
  expect(f.columnsOf("erd-2834", (await f.board()).columns)).toEqual([f.tuesday]);
  expect(await f.appColumnsOf("erd-2834")).toEqual([f.tuesday]);

  // The review cites the exact linked issue, which has no due date, and only suggests.
  expect(await f.preview("erd-2834")).toMatchObject({ publicId: "erd-2834", revision: 2, protected: true,
    review: "LINEAR_HAS_NO_DUE_DATE", suggestedDeadline: null, deadlineSource: "legacy_import", deadline: original.deadline,
    ownerAction: expect.stringContaining("owner"),
    evidence: { createdAt: f.created, importedFrom: "linear", importedExternalId: "ERD-2834",
      linear: { issue: "ERD-2834", issueId: "issue-0001", current: true, connectionState: "active", dueDate: null } } });
  // In automatic mode, without any owner decision, Dot still cannot clear it.
  await expect(f.agentUpdate("erd-2834", 2, { deadline: null })).rejects.toThrow("TASK_DEADLINE_PROTECTED");
  expect((await f.task())!).toMatchObject({ deadline: original.deadline, revision: 2 });

  // The owner clears it in the app; a stale revision is refused first.
  await expect(f.ownerEdit("erd-2834", 1, { deadline: null })).rejects.toThrow("REVISION_CONFLICT");
  await f.ownerEdit("erd-2834", 2, { deadline: null });

  // Agent and app read the same column: Tuesday, not Today.
  const after = await f.board();
  expect(f.columnsOf("erd-2834", after.columns)).toEqual([f.tuesday]);
  const card = after.columns[2].cards.find((row: { publicId: string }) => row.publicId === "erd-2834");
  expect(card).toMatchObject({ inColumnBecause: "planned", plannedDate: f.tuesday, conflicts: [], revision: 3 });
  expect(card).not.toHaveProperty("deadline");
  expect(await f.appColumnsOf("erd-2834")).toEqual([f.tuesday]);
  // Nothing was duplicated and no calendar event or block was made.
  expect(await f.counts()).toEqual(before);

  // The owner's undo brings the deadline back; Dot's placement, now older, can no longer be undone by Dot.
  await f.ownerUndo(3);
  expect((await f.task())!).toMatchObject({ deadline: original.deadline, plannedDate: f.tuesday, revision: 4 });
  await expect(f.undo(placed.activityEventPublicId, 4)).rejects.toThrow("REVISION_CONFLICT");
  expect(await f.appColumnsOf("erd-2834")).toEqual([f.tuesday]);
});

test("undoing a placement puts the card back where it was", async () => {
  const f = await setup();
  const placed = await f.place("erd-2834", 1, f.tuesday);
  await f.undo(placed.activityEventPublicId, 2);
  const restored = (await f.task())!;
  expect(restored.revision).toBe(3);
  expect(restored.plannedDate).toBeUndefined();
  expect(f.columnsOf("erd-2834", (await f.board()).columns)).toEqual([f.today]);
  expect(await f.appColumnsOf("erd-2834")).toEqual([f.today]);
});

test("deadline reviews never suggest a change without current word from the source", async () => {
  const f = await setup();
  expect(await f.preview("real-deadline")).toMatchObject({ protected: true, review: "SET_IN_KLAXON", deadlineSource: "klaxon",
    signals: [] });
  await expect(f.agentUpdate("real-deadline", 1, { deadline: null })).rejects.toThrow("TASK_DEADLINE_PROTECTED");
  // Equal to its creation time, but nothing authoritative says it has no due date.
  const unlinked = await f.preview("unlinked-import");
  expect(unlinked).toMatchObject({ review: "OWNER_REVIEW", signals: ["imported_without_time_zone", "equals_creation_time"] });
  expect(unlinked).not.toHaveProperty("suggestedDeadline");
  // A mirror that is withdrawn, never refreshed, or behind a paused connection does not speak for Linear.
  const link = await f.t.run(async ({ db }) => (await db.query("externalLinks").collect())[0]);
  const connection = link.connectionId!;
  for (const degrade of [
    () => f.t.run(({ db }) => db.patch(link._id, { cached: { ...link.cached, status: "Unassigned" } })),
    () => f.t.run(({ db }) => db.patch(link._id, { cached: { status: "Todo" } })),
    () => f.t.run(({ db }) => db.patch(connection, { state: "paused" })),
  ]) {
    await degrade();
    const review = await f.preview("erd-2834");
    expect(review).toMatchObject({ review: "LINEAR_NOT_CURRENT", evidence: { linear: { current: false } } });
    expect(review).not.toHaveProperty("suggestedDeadline");
    await f.t.run(async ({ db }) => { await db.replace(link._id, (({ _id, _creationTime, ...rest }) => rest)(link));
      await db.patch(connection, { state: "active" }); });
  }
  await f.t.run(({ db }) => db.patch(link._id, { refreshedAt: undefined }));
  expect(await f.preview("erd-2834")).toMatchObject({ review: "LINEAR_NOT_CURRENT" });

  // Moving a card with a real deadline reports the conflict and leaves the deadline alone.
  const real = (await f.preview("real-deadline")).deadline;
  const moved = await f.place("real-deadline", 1, addLocalDays(f.today, 5));
  expect(moved.board.conflicts).toEqual(["deadline_before_planned_date"]);
  const kept = await f.t.run(async ({ db }) => (await db.query("tasks").collect()).find(row => row.publicId === "real-deadline"));
  expect(kept).toMatchObject({ deadline: real, plannedDate: addLocalDays(f.today, 5) });
});

test("placing refuses stale revisions, locked blocks, finished cards and past days", async () => {
  const f = await setup();
  await expect(f.place("erd-2834", 7, f.tuesday)).rejects.toThrow("REVISION_CONFLICT");
  await expect(f.place("locked", 1, f.tuesday)).rejects.toThrow("BLOCK_LOCKED");
  await expect(f.place("erd-2834", 1, addLocalDays(f.today, -1))).rejects.toThrow("INVALID_ARGUMENT");
  await expect(f.place("erd-2834", 1, "2026-02-30")).rejects.toThrow("INVALID_ARGUMENT");
  // Clearing a day works and is idempotent by operation ID.
  await f.place("erd-2834", 1, f.tuesday);
  const args = { ...auth, publicId: "erd-2834", expectedRevision: 2, plannedDate: null, ...op() };
  const cleared = await f.t.mutation(anyApi.agentBoard.setPlannedDate, args);
  expect(await f.t.mutation(anyApi.agentBoard.setPlannedDate, args)).toEqual(cleared);
  expect(cleared.board.plannedDate).toBeNull();
  await f.t.run(({ db }) => db.patch("tasks", f.ids.erd, { status: "done" }));
  await expect(f.place("erd-2834", 3, f.tuesday)).rejects.toThrow("INVALID_STATE");
});

test("when the owner reviews plans, placing waits for approval", async () => {
  const f = await setup("review");
  await expect(f.place("erd-2834", 1, f.tuesday)).rejects.toThrow("AUTONOMY_APPROVAL_REQUIRED");
  expect((await f.task())!.plannedDate).toBeUndefined();
});

test("the board lists each calendar's freshness and the owner's rules", async () => {
  const f = await setup();
  const { calendars, rules } = await f.board();
  expect(calendars).toEqual({ sources: [], outlookConnected: false, googleConnected: false });
  expect(rules).toMatchObject({ planApplication: "automatic", workHours: [], bufferMinutes: 0, lockManuallyMovedBlocks: true });
  await f.t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { ...recordVersion, workspaceId: f.ids.workspaceId,
      userId: f.ids.ownerId, provider: "ical", publicId: "feed", state: "active", accountId: "ical-outlook-" + "a".repeat(40),
      scopeIds: ["feed"], requestedScopes: ["calendar:read"], grantedScopes: ["calendar:read"], metadataPolicy: "minimal",
      label: "Outlook calendar" });
    await db.insert("syncCheckpoints", { workspaceId: f.ids.workspaceId, connectionId, stream: "ical:feed", publicId: "cp",
      createdAt: f.now, updatedAt: f.now, revision: 0, icalFeed: { connectionRevision: 1, failures: 0, lastSuccessAt: f.now - 3 * 3_600_000 } });
  });
  const stale = (await f.board()).calendars;
  expect(stale).toMatchObject({ outlookConnected: false, sources: [{ kind: "calendar_link", service: "outlook",
    label: "Outlook calendar", state: "active", stale: true }] });
  expect(JSON.stringify(stale)).not.toMatch(/https?:/);
});

test("each visible card reflects project and task exclusions without publishing the exclusion list", async () => {
  const f = await setup();
  const { workspaceId } = f.ids;
  await f.t.run(async ({ db }) => {
    const projectId = await db.insert("projects", { workspaceId, publicId: "chosen", name: "Chosen", rank: 0, ...recordVersion });
    for (const publicId of ["allowed", "excluded"]) {
      await db.insert("tasks", taskRecord(workspaceId, publicId, { plannedDate: f.today, projectId }));
    }
    const preferences = (await db.query("preferences").unique())!;
    await db.patch(preferences._id, { autonomyPolicy: { ...preferences.autonomyPolicy,
      scope: { kind: "projects", projectPublicIds: ["chosen"] }, excludedTaskPublicIds: ["excluded", "private-id"] } });
  });
  const board = await f.board();
  const cards = board.columns[0].cards;
  expect(cards).toEqual(expect.arrayContaining([
    expect.objectContaining({ publicId: "allowed", inPlanningScope: true }),
    expect.objectContaining({ publicId: "excluded", inPlanningScope: false }),
    expect.objectContaining({ publicId: "real-deadline", inPlanningScope: false }),
  ]));
  expect(JSON.stringify(board)).not.toContain("private-id");
  await expect(f.place("excluded", 1, f.tuesday)).rejects.toThrow("AUTONOMY_OUT_OF_SCOPE");
  await expect(f.place("allowed", 1, f.tuesday)).resolves.toMatchObject({ revision: 2 });
});
