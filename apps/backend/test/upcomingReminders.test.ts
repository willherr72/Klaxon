import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const timezone = "America/Chicago";
const from = "2026-11-01";
const start = Date.parse("2026-11-01T05:00Z");
const end = Date.parse("2026-11-08T06:00Z");

async function fixture() {
  const t = convexTest({ schema, transactionLimits: { documentsRead: 44 }, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
  } });
  const [user, other] = await t.run(({ db }) => Promise.all([db.insert("users", {}), db.insert("users", {})]));
  const owner = t.withIdentity({ subject: user });
  const outsider = t.withIdentity({ subject: other });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const { _id: otherWorkspaceId } = await outsider.mutation(anyApi.workspaces.ensurePersonal, {});
  const args = { workspaceId, from, timezone };
  const read = () => owner.query(anyApi.agenda.upcoming, args);
  return { t, owner, outsider, args, workspaceId, otherWorkspaceId, read };
}

test("Upcoming pages undated ready and in-progress commitments by rank and stable ID", async () => {
  const { t, owner, outsider, workspaceId, otherWorkspaceId } = await fixture();
  // More eligible tasks than the fixture's 44-document read limit.
  const ids = Array.from({ length: 50 }, (_, i) => "unplanned-" + String(i).padStart(2, "0"));
  // Portable workspace restores accept longer public IDs than task creation.
  ids[10] += "-" + "a".repeat(4096);
  const firstByRank = ids.length - 1;
  const rows = await t.run(async ({ db }) => {
    const rows = [];
    for (let i = ids.length - 1; i >= 0; i--) {
      rows[i] = await db.insert("tasks", taskRecord(workspaceId, ids[i], {
        title: "Task " + i, status: i % 2 ? "ready" : "in_progress", rank: i === firstByRank ? -1 : 3,
        ...(i === 0 && { deadline: { kind: "date", date: from } }),
      }));
    }
    for (const status of ["waiting", "inbox", "done", "archived"] as const) {
      await db.insert("tasks", taskRecord(workspaceId, status, { status }));
    }
    await db.insert("tasks", taskRecord(workspaceId, "already-planned", { plannedDate: from }));
    await db.insert("tasks", taskRecord(otherWorkspaceId, "foreign"));
    await db.insert("timeBlocks", { workspaceId, publicId: "reservation", taskId: rows[0], title: "Work",
      startAt: start, endAt: start + 60_000, timezone: "UTC", localDate: from, origin: "manual", locked: true, ...recordVersion });
    return rows;
  });
  const page = (cursor?: string | null) => owner.query(anyApi.agenda.unplannedCommitments, { workspaceId, cursor });
  const publicIds = (items: { publicId: string }[]) => items.map(row => row.publicId);
  const first = await page();
  expect(first.items).toHaveLength(12);
  expect(publicIds(first.items)).toEqual([ids[firstByRank], ...ids.slice(0, 11)]);
  expect(first.items[1]).toEqual({ publicId: ids[0], title: "Task 0", status: "in_progress" });
  expect(await page(null)).toEqual(first);
  expect(typeof first.nextCursor).toBe("string");
  // The row that anchored page one can leave the result before page two loads.
  await t.run(({ db }) => db.patch(rows[10], { plannedDate: from }));
  let cursor = first.nextCursor;
  for (const start of [11, 23, 35, 47]) {
    expect(typeof cursor).toBe("string");
    const next = await page(cursor);
    expect(publicIds(next.items)).toEqual(ids.slice(start, Math.min(start + 12, firstByRank)));
    cursor = next.nextCursor;
  }
  expect(cursor).toBeNull();
  expect(publicIds((await page()).items)).toEqual([ids[firstByRank], ...ids.slice(0, 10), ids[11]]);

  await expect(t.query(anyApi.agenda.unplannedCommitments, { workspaceId })).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(outsider.query(anyApi.agenda.unplannedCommitments, { workspaceId, cursor: first.nextCursor }))
    .rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(outsider.query(anyApi.agenda.unplannedCommitments, { workspaceId: otherWorkspaceId, cursor: first.nextCursor }))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  for (const invalid of ["", "garbage", "[]", "null", "x".repeat(4097)]) {
    await expect(page(invalid)).rejects.toThrow(/INVALID_ARGUMENT/);
  }
  const [scope] = JSON.parse(first.nextCursor);
  for (const invalid of [[scope, "3", ids[10]], [scope, 3, ""], [scope, 3, null], [scope, 3, ids[10], 1]]) {
    await expect(page(JSON.stringify(invalid))).rejects.toThrow(/INVALID_ARGUMENT/);
  }
});

test("Upcoming shows waiting follow-ups in their local week alongside independent commitments", async () => {
  const { t, workspaceId, otherWorkspaceId, read } = await fixture();
  await t.run(async ({ db }) => {
    for (const [id, fields] of [
      ["vendor", { status: "waiting", followUpDate: from, deadline: { kind: "date", date: "2026-11-03" } }],
      ["last-day", { status: "waiting", followUpDate: "2026-11-07" }],
      ["earlier", { status: "waiting", followUpDate: "2026-10-31" }],
      ["next-week", { status: "waiting", followUpDate: "2026-11-08" }],
      ["resolved", { status: "done", followUpDate: from }],
      ["ready", { status: "ready", followUpDate: from }],
    ] as const) await db.insert("tasks", taskRecord(workspaceId, id, fields));
    await db.insert("tasks", taskRecord(otherWorkspaceId, "other-workspace", { status: "waiting", followUpDate: from }));
  });
  const result = await read();
  expect(result.partial).toBe(false);
  expect(result.items.map(({ kind, publicId, date }: { kind: string; publicId: string; date: string }) =>
    [kind, publicId, date])).toEqual([
    ["follow_up", "vendor", from], ["deadline", "vendor", "2026-11-03"], ["follow_up", "last-day", "2026-11-07"],
  ]);
  await t.run(async ({ db }) => {
    for (let i = 0; i < 13; i++) await db.insert("tasks", taskRecord(workspaceId, "more-" + i, {
      status: "waiting", followUpDate: from,
    }));
  });
  const crowded = await read();
  expect(crowded.items).toHaveLength(12);
  expect(crowded.partial).toBe(true);
});

test("Upcoming shows current reminder times and dormancy across seven local days", async () => {
  const { t, owner, outsider, args, workspaceId, otherWorkspaceId, read } = await fixture();
  const { targetPublicId: activeId } = await owner.mutation(anyApi.reminders.create, { workspaceId,
    operationId: crypto.randomUUID(), reminder: { title: "Active", dueAt: start, timezone } });
  await t.run(async ({ db }) => {
    const insert = (publicId: string, fields: Partial<Doc<"reminders">>) => db.insert("reminders", {
      ...recordVersion, workspaceId, publicId, title: publicId, state: "pending", dueAt: start,
      timezone: "UTC", priority: "normal", ...fields,
    });
    await insert("imported", { dueAt: start + 1 });
    await insert("imported-snooze", { state: "snoozed", dueAt: start - 1, snoozeUntil: start + 2 });
    await insert("restored-snooze", { state: "snoozed", dueAt: start - 1, snoozeUntil: end - 1,
      nextTriggerAt: end - 1 });
    await insert("before", { dueAt: start - 1 });
    await insert("next-week", { dueAt: end, nextTriggerAt: end });
    await insert("snoozed-outside", { state: "snoozed", snoozeUntil: end });
    await insert("stale-index", { dueAt: end, nextTriggerAt: start });
    for (const state of ["dismissed", "completed", "fired"] as const) await insert(state, { state });
    await insert("foreign", { workspaceId: otherWorkspaceId });
  });
  await expect(outsider.query(anyApi.agenda.upcoming, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const result = await read();
  expect(result).toEqual({ from, until: "2026-11-08", timezone, partial: false, items: [
    { kind: "reminder", publicId: activeId, title: "Active", date: from, at: start, dormant: false },
    { kind: "reminder", publicId: "imported", title: "imported", date: from, at: start + 1, dormant: true },
    { kind: "reminder", publicId: "imported-snooze", title: "imported-snooze", date: from, at: start + 2, dormant: true },
    { kind: "reminder", publicId: "restored-snooze", title: "restored-snooze", date: "2026-11-07", at: end - 1, dormant: true },
  ] });
  const page = await owner.query(anyApi.agenda.upcomingPage, args);
  expect(page.items).toEqual(result.items);
  expect(page.nextCursor).toBeNull();
  expect(await read()).toEqual(result);
  await t.run(async ({ db }) => {
    const occurrences = await db.query("reminderOccurrences").collect();
    expect(occurrences.map(o => o.reminderPublicId)).toEqual([activeId]);
    expect(await db.system.query("_scheduled_functions").collect()).toEqual([]);
  });
});

test("every commitment is reachable exactly once under the same read budget on every page", async () => {
  const { t, owner, args, workspaceId, otherWorkspaceId } = await fixture();
  const expected: string[] = [];
  await t.run(async ({ db }) => {
    for (const status of ["waiting", "inbox", "in_progress", "ready"] as const) {
      for (let n = 0; n < 32; n++) {
        const publicId = status + "-" + n;
        const deadline = n % 2 ? { kind: "date" as const, date: from } : { kind: "instant" as const, at: start };
        await db.insert("tasks", taskRecord(workspaceId, publicId, { status, plannedDate: from,
          title: "Same title", rank: n % 3, deadline, followUpDate: from }));
        expected.push("planned:" + publicId, "deadline:" + publicId);
        if (status === "waiting") expected.push("follow_up:" + publicId);
      }
    }
    for (const state of ["pending", "snoozed"] as const) {
      for (let n = 0; n < 36; n++) {
        const publicId = state + "-" + n;
        await db.insert("reminders", { ...recordVersion, workspaceId, publicId, title: "Same title", state,
          dueAt: n % 2 ? start - n : start, snoozeUntil: n % 2 ? start : undefined,
          timezone, priority: "normal" });
        expected.push("reminder:" + publicId);
      }
    }
    for (const [id, date, at] of [["before", "2026-10-31", start - 1], ["after", "2026-11-08", end]] as const) {
      await db.insert("tasks", taskRecord(workspaceId, id, { plannedDate: date, status: "waiting", followUpDate: date,
        deadline: { kind: "instant", at } }));
    }
    await db.insert("tasks", taskRecord(otherWorkspaceId, "foreign", { plannedDate: from }));
    await db.insert("tasks", taskRecord(workspaceId, "final", { deadline: { kind: "instant", at: end - 1 } }));
    expected.push("deadline:final");
  });
  type Item = { kind: string; publicId: string; date: string; at?: number };
  const items: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: { items: Item[]; nextCursor: string | null } =
      await owner.query(anyApi.agenda.upcomingPage, { ...args, cursor });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThanOrEqual(12);
    if (page.nextCursor !== null) expect(page.items).toHaveLength(12);
    items.push(...page.items);
    expect(items.length).toBeLessThanOrEqual(expected.length);
    cursor = page.nextCursor;
  } while (cursor !== null);
  expect(items.map(item => item.kind + ":" + item.publicId).sort()).toEqual(expected.sort());
  const moments = items.map(item => item.at ?? start - 1);
  expect(moments).toEqual([...moments].sort((a, b) => a - b));
  expect(items.at(-1)?.date).toBe("2026-11-07");
});

test("a continuation survives a deleted anchor and is restricted to its authorized week", async () => {
  const { t, owner, outsider, args, workspaceId, otherWorkspaceId } = await fixture();
  const ids = await t.run(async ({ db }) => {
    const entries = [];
    for (let i = 0; i < 24; i++) {
      const publicId = "t-" + String(i).padStart(2, "0");
      entries.push(await db.insert("tasks", taskRecord(workspaceId, publicId, { plannedDate: from })));
    }
    return entries;
  });
  const readPage = (cursor?: string) => owner.query(anyApi.agenda.upcomingPage, { ...args, cursor });
  const first = await readPage();
  expect(await readPage()).toEqual(first);
  const cursor = first.nextCursor;
  expect(typeof cursor).toBe("string");
  await t.run(({ db }) => db.delete(ids[11]));
  const next = await readPage(cursor);
  expect(next.nextCursor).toBeNull();
  expect(next.items.map((row: { publicId: string }) => row.publicId)).toEqual(
    Array.from({ length: 12 }, (_, i) => "t-" + (i + 12)));
  for (const input of [{ from: "2026-11-02" }, { timezone: "UTC" }, { from: "2026-02-30" },
    { timezone: "Unknown/Test" }, { cursor: "garbage" }, { cursor: "" }, { cursor: "x".repeat(20_000) }]) {
    await expect(owner.query(anyApi.agenda.upcomingPage, { ...args, cursor, ...input })).rejects.toThrow(/INVALID_ARGUMENT/);
  }
  await expect(outsider.query(anyApi.agenda.upcomingPage, { ...args, cursor, workspaceId: otherWorkspaceId }))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(outsider.query(anyApi.agenda.upcomingPage, { ...args, cursor })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(t.query(anyApi.agenda.upcomingPage, { ...args, cursor })).rejects.toThrow(/UNAUTHENTICATED/);
  const [scope, keys] = JSON.parse(cursor);
  const index = keys.findIndex((key: unknown) => key !== null);
  for (const change of [["2026-10-31", 1, ids[0]], [from, "invalid", ids[0]],
    [from, 1, otherWorkspaceId], [from, 1, ids[0], "extra"]]) {
    const changed = [...keys];
    changed[index] = change;
    await expect(readPage(JSON.stringify([scope, changed]))).rejects.toThrow(/INVALID_ARGUMENT/);
  }
  await t.run(async ({ db }) => {
    const membership = await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId)).unique();
    await db.delete(membership!._id);
  });
  await expect(readPage(cursor)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("Upcoming finds a sparse imported reminder beyond unrelated rows and flags only a truncated agenda", async () => {
  const { t, workspaceId, read } = await fixture();
  const row = { ...recordVersion, workspaceId, title: "Later", state: "pending" as const,
    dueAt: end, timezone, priority: "normal" as const };
  await t.run(async ({ db }) => {
    for (let i = 0; i < 105; i++) await db.insert("reminders", { ...row, publicId: String(i) });
  });
  expect(await read()).toMatchObject({ partial: false, items: [] });
  await t.run(({ db }) => db.insert("reminders", { ...row, publicId: "past-bound", dueAt: start }));
  expect(await read()).toMatchObject({ partial: false, items: [{ publicId: "past-bound", dormant: true }] });
  await t.run(async ({ db }) => {
    for (let i = 1; i < 12; i++) await db.insert("reminders", { ...row, publicId: `match-${i}`, dueAt: start + i });
  });
  expect((await read()).partial).toBe(false);
  await t.run(({ db }) => db.insert("reminders", { ...row, publicId: "extra", dueAt: start + 12 }));
  const capped = await read();
  expect(capped.partial).toBe(true);
  expect(capped.items).toHaveLength(12);
  expect(capped.items.at(-1)).toMatchObject({ publicId: "match-11" });
});

test("a rollback across midnight preserves adjacent local weeks and the date order of interior pages", async () => {
  const { t, owner, workspaceId } = await fixture();
  const timezone = "America/St_Johns";
  const midnight = Date.parse("2006-10-29T02:30:00Z");
  // Local Sunday lasts one minute, then the clock returns to Saturday for 59 minutes.
  const times = [midnight - 1, midnight, midnight + 59_999, midnight + 60_000,
    midnight + 3_599_999, midnight + 3_600_000];
  await t.run(async ({ db }) => {
    for (const [i, at] of times.entries()) {
      for (let n = 0; n < 8; n++) {
        const publicId = i + "-" + n;
        if (n % 2) await db.insert("tasks", taskRecord(workspaceId, publicId, { deadline: { kind: "instant", at } }));
        else await db.insert("reminders", { ...recordVersion, workspaceId, publicId, title: publicId,
          dueAt: at, timezone, priority: "normal", state: "pending" });
      }
    }
  });
  async function readWeek(from: string) {
    let cursor: string | null = null;
    const rows: { at: number; date: string; publicId: string }[] = [];
    do {
      const page: { items: typeof rows; nextCursor: string | null } =
        await owner.query(anyApi.agenda.upcomingPage, { workspaceId, from, timezone, cursor });
      rows.push(...page.items);
      expect(rows.length).toBeLessThanOrEqual(48);
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(rows.map(row => row.publicId)).size).toBe(rows.length);
    return rows;
  }
  const saturday = [0, 3, 4].flatMap(i => Array(8).fill(times[i]));
  const sunday = [1, 2, 5].flatMap(i => Array(8).fill(times[i]));
  const prior = await readWeek("2006-10-22");
  expect(prior.map(row => row.at)).toEqual(saturday);
  expect(prior.every(row => row.date === "2006-10-28")).toBe(true);
  const following = await readWeek("2006-10-29");
  expect(following.map(row => row.at)).toEqual(sunday);
  expect(following.every(row => row.date === "2006-10-29")).toBe(true);
  for (const [from, expected] of [["2006-10-22", saturday], ["2006-10-29", sunday]] as const) {
    const preview = await owner.query(anyApi.agenda.upcoming, { workspaceId, from, timezone });
    expect(preview.items.map((row: { at: number }) => row.at)).toEqual(expected.slice(0, 12));
    expect(preview.partial).toBe(true);
  }
  expect((await readWeek("2006-10-26")).map(row => row.at)).toEqual([...saturday, ...sunday]);
});
