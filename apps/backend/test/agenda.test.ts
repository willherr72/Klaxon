import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

test("Today fills focus from active tasks in saved order and distinguishes a bounded scan from an empty plan", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const userId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: userId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const localDate = "2026-11-01";
  const args = { workspaceId, localDate, timezone: "UTC", asOf: Date.parse(localDate + "T10:00:00Z") };
  const { planId, closed, active } = await t.run(async ({ db }) => {
    const closed = await Promise.all(Array.from({ length: 40 }, (_, i) =>
      db.insert("tasks", taskRecord(workspaceId, "closed-" + i, { status: i % 2 ? "done" : "archived" }))));
    const active = await Promise.all(["second", "first"].map(id => db.insert("tasks", taskRecord(workspaceId, id))));
    const planId = await db.insert("dayPlans", { workspaceId, publicId: "plan", localDate, timezone: "UTC",
      source: "manual", focusTaskIds: [...closed.slice(0, 8), ...active], ...recordVersion });
    return { planId, closed, active };
  });
  const focus = async () => (await owner.query(anyApi.agenda.today, args)).focus;
  const visible = await focus();
  expect(visible.items.map((task: { publicId: string }) => task.publicId)).toEqual(["second", "first"]);
  expect(visible.partial).toBe(false);
  await t.run(({ db }) => db.patch(planId, { focusTaskIds: [...closed, ...active] }));
  expect(await focus()).toEqual({ items: [], partial: true });
  await t.run(({ db }) => db.patch(planId, { focusTaskIds: closed }));
  expect(await focus()).toEqual({ items: [], partial: false });
  const extra = await t.run(async ({ db }) =>
    Promise.all(Array.from({ length: 7 }, (_, i) => db.insert("tasks", taskRecord(workspaceId, "extra-" + i)))));
  await t.run(({ db }) => db.patch(planId, { focusTaskIds: [active[0], ...closed.slice(0, 2), ...active, ...extra] }));
  const full = await focus();
  expect(full.items.map((task: { publicId: string }) => task.publicId)).toEqual([
    "second", "first", "extra-0", "extra-1", "extra-2", "extra-3", "extra-4", "extra-5",
  ]);
  expect(full.partial).toBe(true);
});

test("Today separates planned work, overdue deadlines, waiting follow-ups and unscheduled work", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [a, b] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: a });
  const outsider = t.withIdentity({ subject: b });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const localDate = "2026-11-01";
  const asOf = Date.parse("2026-11-01T07:30:00Z");
  const args = { workspaceId, localDate, timezone: "America/Chicago", asOf };
  await t.run(async ({ db }) => {
    for (const [id, fields] of [
      ["planned", { plannedDate: localDate, priority: "high", deadline: { kind: "date", date: "2026-11-04" } }],
      ["previous-shift", { plannedDate: "2026-10-31", status: "in_progress" }],
      ["finished-shift", { plannedDate: "2026-10-31", status: "done" }],
      ["archived-shift", { plannedDate: "2026-10-31", status: "archived" }],
      ["yesterday", { deadline: { kind: "date", date: "2026-10-31" } }],
      ["earlier", { deadline: { kind: "instant", at: asOf - 1 } }],
      ["due-today", { deadline: { kind: "date", date: localDate } }],
      ["later", { deadline: { kind: "instant", at: Date.parse("2026-11-02T05:30:00Z") } }],
      ["waiting", { status: "waiting", followUpDate: localDate, waitingPerson: "Vendor" }],
      ["done", { status: "done", plannedDate: localDate, deadline: { kind: "date", date: "2026-10-31" } }],
      ["backlog", {}],
    ] as const) await db.insert("tasks", taskRecord(workspaceId, id, fields));
  });
  await expect(outsider.query(anyApi.agenda.today, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const today = await owner.query(anyApi.agenda.today, args);
  const ids = (group: { items: { publicId: string }[] }) => group.items.map(row => row.publicId).sort();
  expect(ids(today.planned)).toEqual(["planned"]);
  expect(today.earlierPlanned).toMatchObject({ partial: false, items: [
    { publicId: "previous-shift", plannedDate: "2026-10-31", revision: 1 },
  ] });
  expect(ids(today.overdue)).toEqual(["earlier", "yesterday"]);
  expect(ids(today.dueToday)).toEqual(["due-today", "later"]);
  expect(ids(today.followUps)).toEqual(["waiting"]);
  expect(ids(today.unplanned)).toContain("backlog");
  expect(today.planned.partial).toBe(false);
  expect(today.planned.items[0].deadline).toEqual({ kind: "date", date: "2026-11-04" });
  expect(today.planned.items[0]).not.toHaveProperty("description");
  const upcoming = await owner.query(anyApi.agenda.upcoming, { workspaceId, from: "2026-11-02", timezone: args.timezone });
  expect(upcoming.items.map((item: { kind: string; publicId: string; date: string }) =>
    [item.kind, item.publicId, item.date])).toEqual([["deadline", "planned", "2026-11-04"]]);

  // Eight high-priority date-only items fill the preview, hiding the next timed deadline.
  await t.run(async ({db}) => {
    for (let n = 0; n < 8; n++) {
      await db.insert("tasks", taskRecord(workspaceId, "date-only-" + n, {
        priority: "urgent", deadline: { kind: "date", date: localDate },
      }));
    }
  });
  const cutoff = Date.parse("2026-11-02T05:30:00Z");
  for (const at of [cutoff - 1, cutoff]) {
    const before = await owner.query(anyApi.agenda.today, { ...args, asOf: at });
    expect(before.dueToday.items).toHaveLength(8);
    expect(before.dueToday.partial).toBe(true);
    expect(ids(before.dueToday)).not.toContain("later");
    expect(before.nextDeadlineAt).toBe(cutoff);
    expect(ids(before.overdue)).not.toContain("later");
  }
  const after = await owner.query(anyApi.agenda.today, { ...args, asOf: cutoff + 1 });
  expect(ids(after.overdue)).toContain("later");
  expect(after.nextDeadlineAt).toBeUndefined();

  const olderIds = Array.from({ length: 7 }, (_, i) => "older-" + i);
  await t.run(async ({ db }) => {
    for (const [rank, id] of olderIds.entries()) {
      await db.insert("tasks", taskRecord(workspaceId, id, {
        plannedDate: "2026-10-01", rank, status: rank % 2 ? "waiting" : "ready",
      }));
    }
  });
  const exact = (await owner.query(anyApi.agenda.today, args)).earlierPlanned;
  expect(exact.partial).toBe(false);
  expect(exact.items.map((row: { publicId: string }) => row.publicId)).toEqual([...olderIds, "previous-shift"]);
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "late-october", { plannedDate: "2026-10-30" })));
  const overflow = (await owner.query(anyApi.agenda.today, args)).earlierPlanned;
  expect(overflow.partial).toBe(true);
  expect(overflow.items.map((row: { publicId: string }) => row.publicId)).toEqual([...olderIds, "late-october"]);
  expect(typeof overflow.nextCursor).toBe("string");
  // Advancing should work even if the owner completes the final row of the previous page.
  await t.run(async ({ db }) => {
    const last = await db.query("tasks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", "late-october")).unique();
    await db.patch(last!._id, { status: "done" });
  });
  const nextArgs = { ...args, earlierCursor: overflow.nextCursor };
  const next = await owner.query(anyApi.agenda.today, nextArgs);
  expect(next.earlierPlanned).toMatchObject({ items: [{ publicId: "previous-shift" }], nextCursor: null, partial: false });
  expect(next.planned).toEqual(today.planned);
  await expect(outsider.query(anyApi.agenda.today, nextArgs)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(owner.query(anyApi.agenda.today, { ...nextArgs, localDate: "2026-11-02", asOf: asOf + 86400000 }))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(owner.query(anyApi.agenda.today, { ...args, earlierCursor: "broken" })).rejects.toThrow(/INVALID_ARGUMENT/);
});

test("Today reports completed planned work and task origins, and navigation counts stay bounded", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [a, b] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: a });
  const outsider = t.withIdentity({ subject: b });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const localDate = "2026-11-01";
  const args = { workspaceId, localDate, timezone: "UTC", asOf: Date.parse(localDate + "T10:00:00Z") };
  await t.run(async ({ db }) => {
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: a, publicId: "linear-connection",
      accountId: "private-account", provider: "linear", state: "active", scopeIds: [], metadataPolicy: "busy_only", ...recordVersion });
    await db.insert("tasks", taskRecord(workspaceId, "imported", { plannedDate: localDate, source: { kind: "integration", connectionId } }));
    await db.insert("tasks", taskRecord(workspaceId, "migrated", { plannedDate: localDate, source: { kind: "legacy", source: "Klaxon v1" } }));
    await db.insert("tasks", taskRecord(workspaceId, "daily", { plannedDate: localDate, repeat: "daily" }));
    await db.insert("tasks", taskRecord(workspaceId, "finished", { plannedDate: localDate, status: "done", source: { kind: "manual" } }));
    await db.insert("tasks", taskRecord(workspaceId, "finished-yesterday", { plannedDate: "2026-10-31", status: "done" }));
    for (let n = 0; n < 101; n++) await db.insert("tasks", taskRecord(workspaceId, "inbox-" + n, { status: "inbox" }));
    await db.insert("tasks", taskRecord(workspaceId, "waiting", { status: "waiting" }));
  });
  const today = await owner.query(anyApi.agenda.today, args);
  expect(today.completed).toMatchObject({ partial: false, items: [{ publicId: "finished", origin: { kind: "manual" } }] });
  const planned = Object.fromEntries(today.planned.items.map((row: { publicId: string }) => [row.publicId, row]));
  expect(planned.imported).toMatchObject({ origin: { kind: "integration" }, originProvider: "linear" });
  expect(planned.imported.origin).not.toHaveProperty("connectionId");
  expect(planned.migrated).toMatchObject({ origin: { kind: "legacy", label: "Klaxon v1" } });
  expect(planned.daily.repeats).toBe(true);
  expect(planned.migrated).not.toHaveProperty("repeats");
  expect(await owner.query(anyApi.agenda.navCounts, { workspaceId })).toEqual({
    inbox: { count: 99, partial: true }, waiting: { count: 1, partial: false },
  });
  await expect(outsider.query(anyApi.agenda.navCounts, { workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("Board returns consecutive day columns with open work first, completed work after and no archived rows", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [a, b] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: a });
  const outsider = t.withIdentity({ subject: b });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "normal-late", { plannedDate: "2026-11-01", rank: 2 }));
    await db.insert("tasks", taskRecord(workspaceId, "normal-early", { plannedDate: "2026-11-01", rank: 1, status: "in_progress" }));
    await db.insert("tasks", taskRecord(workspaceId, "urgent", { plannedDate: "2026-11-01", priority: "urgent", rank: 9 }));
    await db.insert("tasks", taskRecord(workspaceId, "finished", { plannedDate: "2026-11-01", status: "done" }));
    await db.insert("tasks", taskRecord(workspaceId, "archived", { plannedDate: "2026-11-01", status: "archived" }));
    await db.insert("tasks", taskRecord(workspaceId, "tomorrow", { plannedDate: "2026-11-02", status: "waiting", estimateMinutes: 45 }));
    await db.insert("tasks", taskRecord(workspaceId, "outside", { plannedDate: "2026-11-03" }));
    await db.insert("tasks", taskRecord(workspaceId, "unplanned"));
    for (let n = 0; n < 101; n++) await db.insert("tasks", taskRecord(workspaceId, "busy-" + String(n).padStart(3, "0"), { plannedDate: "2026-11-10", rank: n }));
  });
  const board = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-01", days: 2 });
  expect(board.columns.map((column: { localDate: string }) => column.localDate)).toEqual(["2026-11-01", "2026-11-02"]);
  const ids = (index: number) => board.columns[index].tasks.map((task: { publicId: string }) => task.publicId);
  expect(ids(0)).toEqual(["urgent", "normal-early", "normal-late", "finished"]);
  expect(ids(1)).toEqual(["tomorrow"]);
  expect(board.columns[1].tasks[0]).toMatchObject({ status: "waiting", estimateMinutes: 45, plannedDate: "2026-11-02" });
  expect(board.columns[0].partial).toBe(false);

  const busy = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-10", days: 1 });
  expect(busy.columns[0].tasks).toHaveLength(100);
  expect(busy.columns[0].partial).toBe(true);

  // Once the day rolls over, unfinished work no longer consumes the old column's card limit.
  await t.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "finished-busy", { plannedDate: "2026-11-10", status: "done" })));
  const rolled = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-10", days: 2,
    today: { localDate: "2026-11-11", timezone: "UTC" } });
  expect(rolled.columns[0]).toMatchObject({ partial: false, tasks: [{ publicId: "finished-busy" }] });
  expect(rolled.columns[1].tasks).toHaveLength(100);
  expect(rolled.columns[1].partial).toBe(true);

  for (const days of [0, 8, 1.5]) {
    await expect(owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-01", days })).rejects.toThrow(/INVALID_ARGUMENT/);
  }
  await expect(owner.query(anyApi.agenda.board, { workspaceId, from: "2026-13-01", days: 1 })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(outsider.query(anyApi.agenda.board, { workspaceId, from: "2026-11-01", days: 1 })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("Board's today column also lists carried-over, due and follow-up work, labeled once each", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const a = await t.run(async ({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: a });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const endOfToday = Date.parse("2026-11-05T06:00:00Z"); // Midnight in Chicago (CDT ended Nov 1).
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(workspaceId, "planned", { plannedDate: "2026-11-04", rank: 1 }));
    await db.insert("tasks", taskRecord(workspaceId, "rolled", { plannedDate: "2026-11-02", rank: 2 }));
    await db.insert("tasks", taskRecord(workspaceId, "rolled-done", { plannedDate: "2026-11-02", status: "done" }));
    await db.insert("tasks", taskRecord(workspaceId, "late", { deadline: { kind: "date", date: "2026-11-03" }, rank: 3 }));
    await db.insert("tasks", taskRecord(workspaceId, "tonight", { deadline: { kind: "instant", at: endOfToday - 60_000 }, rank: 4 }));
    await db.insert("tasks", taskRecord(workspaceId, "tomorrow-due", { deadline: { kind: "instant", at: endOfToday + 60_000 } }));
    // Earlier plan and a due date: listed once, as due.
    await db.insert("tasks", taskRecord(workspaceId, "both", { plannedDate: "2026-11-01", deadline: { kind: "date", date: "2026-11-04" }, rank: 5 }));
    await db.insert("tasks", taskRecord(workspaceId, "chase", { status: "waiting", followUpDate: "2026-11-04", rank: 6 }));
    await db.insert("tasks", taskRecord(workspaceId, "chase-later", { status: "waiting", followUpDate: "2026-11-06" }));
    // Planned today and overdue: it stays a planned row.
    await db.insert("tasks", taskRecord(workspaceId, "planned-late", { plannedDate: "2026-11-04", deadline: { kind: "date", date: "2026-11-01" }, rank: 7 }));
    // Overdue but planned for a later day: it shows once, on that day.
    await db.insert("tasks", taskRecord(workspaceId, "moved-on", { plannedDate: "2026-11-05", deadline: { kind: "date", date: "2026-11-01" }, rank: 8 }));
  });
  const today = { localDate: "2026-11-04", timezone: "America/Chicago" };
  const board = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-04", days: 2, today });
  const rows = (index: number) => board.columns[index].tasks.map((task: { publicId: string; carry?: string }) => [task.publicId, task.carry]);
  expect(rows(0)).toEqual([["planned", undefined], ["rolled", "earlier"], ["late", "due"], ["tonight", "due"],
    ["both", "due"], ["chase", "followUp"], ["planned-late", undefined]]);
  // Yesterday and older days retain completions only, even on a separate page from Today.
  const history = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-01", days: 5, today });
  expect(history.columns.slice(0, 3).map((column: { tasks: { publicId: string }[] }) =>
    column.tasks.map(task => task.publicId))).toEqual([[], ["rolled-done"], []]);
  expect(history.columns.slice(3)).toEqual(board.columns);
  const past = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-02", days: 1, today });
  expect(past.columns[0]).toEqual(history.columns[1]);
  // Omitting the viewer's day still returns the saved plan.
  const original = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-02", days: 1 });
  expect(original.columns[0].tasks.map((task: { publicId: string }) => task.publicId)).toEqual(["rolled", "rolled-done"]);
  // Future plans stay on their own day.
  expect(rows(1)).toEqual([["moved-on", undefined]]);
  const later = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-05", days: 1, today });
  expect(later.columns[0].tasks.map((task: { publicId: string }) => task.publicId)).toEqual(["moved-on"]);
  // Without a today, the column is plans only, as before.
  const plain = await owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-04", days: 1 });
  expect(plain.columns[0].tasks.map((task: { publicId: string }) => task.publicId)).toEqual(["planned", "planned-late"]);
  await expect(owner.query(anyApi.agenda.board, { workspaceId, from: "2026-11-04", days: 1,
    today: { localDate: "2026-11-04", timezone: "Not/AZone" } })).rejects.toThrow(/INVALID_ARGUMENT/);
});

test("Board cards show a GitHub pull request reference and hide a Linear mirror the owner cannot read", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const userId = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: userId });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const localDate = "2026-11-01";
  await t.run(async ({ db }) => {
    const review = await db.insert("tasks", taskRecord(workspaceId, "review", { plannedDate: localDate }));
    await db.insert("externalLinks", { workspaceId, taskId: review, publicId: "pr-link", provider: "url", relationship: "reference",
      canonicalUrl: "https://github.com/Fixture-Org/Planner/pull/24", label: "Fixture-Org/Planner#24",
      githubPrKey: "fixture-org/planner#24", ...recordVersion });
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId, publicId: "linear-connection",
      accountId: "private-account", provider: "linear", state: "active", scopeIds: [], metadataPolicy: "busy_only", ...recordVersion });
    const imported = await db.insert("tasks", taskRecord(workspaceId, "imported", { plannedDate: localDate,
      source: { kind: "integration", connectionId } }));
    await db.insert("externalLinks", { workspaceId, taskId: imported, publicId: "linear-link", provider: "linear",
      relationship: "managed_mirror", connectionId, externalObjectId: "issue-1", canonicalUrl: "https://linear.app/fixture/issue/MAINT-42",
      label: "MAINT-42", ...recordVersion });
  });
  const board = await owner.query(anyApi.agenda.board, { workspaceId, from: localDate, days: 1 });
  const rows = Object.fromEntries(board.columns[0].tasks.map((task: { publicId: string }) => [task.publicId, task]));
  expect(rows.review.reference).toEqual({ provider: "github", label: "Planner #24", url: "https://github.com/Fixture-Org/Planner/pull/24" });
  // Without a granted secret, the private Linear identifier and address stay out of the board.
  expect(rows.imported).not.toHaveProperty("reference");
  expect(rows.imported).toMatchObject({ origin: { kind: "integration" }, originProvider: "linear" });
});
