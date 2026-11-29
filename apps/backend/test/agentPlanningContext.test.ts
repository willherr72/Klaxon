import { expect, test } from "vitest";
import { getAgentPlanningContext } from "../convex/model/agentPlanningContext";
import { materializeOccurrence } from "../convex/model/reminderStore";
import { insertWorkspace, recordVersion, taskRecord, testBackend } from "./fixtures";

const date = "2026-11-01";
const timezone = "America/Chicago";
const startAt = Date.parse("2026-11-01T05:00:00Z");
const endAt = Date.parse("2026-11-02T06:00:00Z");

async function fixture() {
  const t = testBackend();
  const grant = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "context-workspace");
    const workspace = (await db.get("workspaces", workspaceId))!;
    return { workspaceId, workspace, userId: workspace.ownerId };
  });
  const read = (input = { date, timezone }) => t.query(({ db }) => getAgentPlanningContext(db, grant, input));
  return { t, grant, read };
}

test("finds unfinished earlier plans in date and rank order within the candidate limit", async () => {
  const { t, grant: { workspaceId }, read } = await fixture();
  await t.run(async ({ db }) => {
    const other = await insertWorkspace(db, "another-planner");
    await db.insert("tasks", taskRecord(other, "private", { plannedDate: "2026-10-01" }));
    for (const status of ["done", "archived"] as const) {
      await db.insert("tasks", taskRecord(workspaceId, status, { status, plannedDate: "2026-10-02" }));
    }
    const statuses = ["waiting", "ready", "in_progress", "inbox", "ready"] as const;
    for (const [index, status] of statuses.entries()) {
      await db.insert("tasks", taskRecord(workspaceId, "older-" + index, { status,
        plannedDate: index === 4 ? "2026-10-31" : "2026-10-30", rank: index === 4 ? -1 : index }));
    }
    await db.insert("tasks", taskRecord(workspaceId, "later", { plannedDate: "2026-11-02" }));
  });
  const { tasks } = await read();
  expect(tasks.partial).toBe(true);
  expect(tasks.items.map(row => row.publicId)).toEqual(["older-0", "older-1", "older-2", "older-3"]);
  expect(tasks.items.every(row => row.plannedDate === "2026-10-30" && row.revision === 1)).toBe(true);
});

test("uses DST-aware day bounds and reveals only caller events under their metadata policy", async () => {
  const { t, grant, read } = await fixture();
  await t.run(async ({ db }) => {
    const { workspaceId, userId } = grant;
    const colleague = await db.insert("users", {});
    const connection = (owner: typeof userId, publicId: string, metadataPolicy: "minimal" | "busy_only") =>
      db.insert("integrationConnections", { workspaceId, userId: owner, publicId, accountId: "hidden-account",
        state: "active", provider: "outlook", scopeIds: [], metadataPolicy, ...recordVersion });
    const event = (connectionId: Awaited<ReturnType<typeof connection>>, publicId: string) =>
      db.insert("calendarEvents", { workspaceId, connectionId, publicId, externalEventId: "hidden-source",
        provider: "outlook", startAt: startAt - 3600_000, endAt: startAt + 3600_000, timezone, localDate: "2026-10-31",
        allDay: false, availability: "busy", title: "Hidden title", lastSeenAt: startAt - 1, ...recordVersion });
    await db.insert("dayPlans", { workspaceId, publicId: "day", localDate: date, timezone,
      source: "manual", focusTaskIds: [], ...recordVersion });
    await db.insert("timeBlocks", { workspaceId, publicId: "booking", title: "Review", timezone, localDate: date,
      origin: "manual", startAt, endAt: startAt + 900_000, locked: true, ...recordVersion });
    await event(await connection(userId, "busy-calendar", "busy_only"), "busy-window");
    await event(await connection(colleague, "private-calendar", "minimal"), "private-window");
  });

  const view = await read();
  expect(view).toMatchObject({ date, timezone, startAt, endAt, workspacePublicId: "context-workspace" });
  expect(view.meetings).toMatchObject({ partial: false, items: [{ publicId: "busy-window", availability: "busy", revision: 1 }] });
  // Honolulu's day starts after the Chicago conflict.
  const shifted = await read({ date, timezone: "Pacific/Honolulu" });
  expect(shifted.meetings.items).toHaveLength(0);
  expect(shifted.dayPlan?.needsReplan).toBe(true);
  const json = JSON.stringify(view);
  for (const hidden of ["private-window", "Hidden title", "hidden-account", "hidden-source", "connectionId", "workspaceId"]) {
    expect(json).not.toContain(hidden);
  }
});

test.each([5, 15])("surfaces the highest-priority planned and unplanned tasks among %i per group", async count => {
  const { t, grant, read } = await fixture();
  await t.run(async ({ db }) => {
    for (const group of ["planned", "unplanned"]) {
      for (let rank = 1; rank <= count; rank++) {
        await db.insert("tasks", taskRecord(grant.workspaceId, group + rank, {
          status: "ready", priority: rank === count ? "urgent" : "low", rank,
          ...(group === "planned" && { plannedDate: date }),
        }));
      }
    }
  });
  const { tasks } = await read();
  expect(tasks.partial).toBe(true);
  expect(tasks.items.map(row => row.publicId)).toEqual([
    "planned" + count, "planned1", "planned2", "planned3",
    "unplanned" + count, "unplanned1", "unplanned2", "unplanned3",
  ]);
});

test("keeps the indexed ID tie order across active statuses", async () => {
  const { t, grant, read } = await fixture();
  const publicIds = ["\uE000", "\u{10000}"];
  await t.run(async ({ db }) => {
    for (const [index, publicId] of publicIds.entries()) {
      await db.insert("tasks", taskRecord(grant.workspaceId, publicId, {
        status: index === 0 ? "ready" : "in_progress", plannedDate: date, rank: 0, priority: "urgent",
      }));
    }
  });
  expect((await read()).tasks.items.map(task => task.publicId)).toEqual(publicIds);
});

test("reports the effective time and current occurrence status of reminders in the requested day", async () => {
  const { t, grant: { workspaceId }, read } = await fixture();
  const snoozeUntil = endAt - 1;
  await t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "linked"));
    const base = { ...recordVersion, workspaceId, taskId, state: "pending" as const,
      priority: "normal" as const, timezone, dueAt: startAt, title: "Inspect the gauge", description: "Private details" };
    await db.insert("reminders", { ...base, publicId: "imported" });
    const live = await db.insert("reminders", { ...base, publicId: "live", nextTriggerAt: startAt });
    await materializeOccurrence(db, (await db.get("reminders", live))!);
    await db.insert("reminders", { ...base, publicId: "restored", state: "snoozed",
      dueAt: startAt - 1, snoozeUntil, nextTriggerAt: snoozeUntil, revision: 2 });
    await db.insert("reminders", { ...base, publicId: "snoozed-past-end", state: "snoozed", snoozeUntil: endAt });
    await db.insert("reminders", { ...base, publicId: "before", dueAt: startAt - 1 });
    await db.insert("reminders", { ...base, publicId: "closed", state: "completed" });
  });
  const { reminders } = await read();
  expect(reminders.partial).toBe(false);
  expect(reminders.items.map(row => row.publicId)).toEqual(["imported", "live", "restored"]);
  expect(reminders.items).toMatchObject([
    { taskPublicId: "linked", dueAt: startAt, triggerAt: startAt, dormant: true, revision: 1 },
    { taskPublicId: "linked", nextTriggerAt: startAt, triggerAt: startAt, dormant: false, revision: 1 },
    { taskPublicId: "linked", dueAt: startAt - 1, nextTriggerAt: snoozeUntil, triggerAt: snoozeUntil, dormant: true, revision: 2 },
  ]);
  expect(reminders.items[0].nextTriggerAt).toBeUndefined();
  expect(JSON.stringify(reminders)).not.toMatch(/Private details|occurrenceKey|workspaceId|"taskId"/);
  expect(await t.run(({ db }) => db.query("reminderOccurrences").collect())).toHaveLength(1);
});

test("caps dormant and active reminder candidates together at forty in effective-time order", async () => {
  const { t, grant: { workspaceId }, read } = await fixture();
  const ids = Array.from({ length: 41 }, (_, index) => "reminder-" + String(index).padStart(2, "0"));
  await t.run(async ({ db }) => {
    for (let index = ids.length - 1; index >= 0; index--) {
      const at = startAt + index;
      const snoozed = index % 2 === 1;
      const id = await db.insert("reminders", { ...recordVersion, workspaceId, publicId: ids[index],
        title: ids[index], priority: "normal", timezone, state: snoozed ? "snoozed" : "pending",
        dueAt: snoozed ? startAt - 1 : at, ...(snoozed && { snoozeUntil: at, nextTriggerAt: at }) });
      if (snoozed) await materializeOccurrence(db, (await db.get("reminders", id))!);
    }
  });
  const { reminders } = await read();
  expect(reminders.partial).toBe(true);
  expect(reminders.items.map(row => row.publicId)).toEqual(ids.slice(0, 40));
});

test("includes portable revisions, ordering and partial flags for tasks, steps and locked blocks", async () => {
  const { t, grant, read } = await fixture();
  const { workspaceId } = grant;
  await t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "deadline", { deadline: { kind: "date", date },
      revision: 4, description: "private-context-detail", priority: "high" }));
    for (let index = 10; index >= 0; index--) {
      await db.insert("taskSteps", { workspaceId, taskId, title: `Step ${index}`, publicId: `step-${index}`,
        rank: index, completed: index === 0, ...recordVersion });
    }
    for (let index = 0; index < 30; index++) await db.insert("tasks", taskRecord(workspaceId, `queue-${index}`));
    const planId = await db.insert("dayPlans", { workspaceId, publicId: "day", localDate: date, timezone,
      source: "manual", focusTaskIds: [taskId], briefing: "hidden-briefing", ...recordVersion, revision: 2 });
    await db.insert("timeBlocks", { workspaceId, publicId: "locked-block", taskId, planId, timezone, localDate: date,
      origin: "manual", startAt, endAt: startAt + 900_000, locked: true, ...recordVersion });
    await db.insert("reminders", { workspaceId, taskId, publicId: "reminder", title: "Call vendor", priority: "normal",
      timezone, dueAt: startAt + 1000, nextTriggerAt: startAt + 1000, state: "pending", ...recordVersion });
  });

  const view = await read();
  expect(view.tasks.partial).toBe(true);
  expect(view.tasks.items[0]).toMatchObject({ publicId: "deadline", revision: 4, steps: { partial: true } });
  expect(view.tasks.items[0].steps.items.map(({ publicId }) => publicId)).toEqual(
    Array.from({ length: 8 }, (_, index) => `step-${index}`));
  expect(view.blocks.items).toMatchObject([{ taskPublicId: "deadline", publicId: "locked-block", locked: true,
    planOwned: true, revision: 1 }]);
  expect(view.reminders.items).toMatchObject([{ taskPublicId: "deadline", publicId: "reminder", nextTriggerAt: startAt + 1000 }]);
  expect(view.dayPlan).toMatchObject({ publicId: "day", revision: 2, focusTaskPublicIds: ["deadline"] });
  expect(JSON.stringify(view)).not.toMatch(/hidden-briefing|private-context-detail|"taskId"|"planId"/);
});
