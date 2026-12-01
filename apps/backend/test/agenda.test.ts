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
