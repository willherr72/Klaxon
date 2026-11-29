import { expect, test } from "vitest";
import { readBackup, writeBackup } from "../convex/model/backupStore";
import { backfillPlanFocus, publishedFocusPlansForTask, replacePublishedFocus, updateFocusMemberships } from "../convex/model/planFocus";
import { insertWorkspace, recordVersion, taskRecord, testBackend } from "./fixtures";

test("portable restore builds focus memberships against the copied task and keeps the portable plan exact", async () => {
  const t = testBackend();
  await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "focus-source");
    const source = (await db.get("workspaces", workspaceId))!;
    const a = await db.insert("tasks", taskRecord(workspaceId, "a"));
    const b = await db.insert("tasks", taskRecord(workspaceId, "b"));
    await db.insert("dayPlans", { workspaceId, publicId: "p", ...recordVersion, timezone: "UTC",
      localDate: "2030-01-05", source: "manual", publishedAt: 1, focusTaskIds: [b, a, b] });
    const payload = await readBackup(db, source);
    const copy = await writeBackup(db, source.ownerId, payload);
    const plan = (await db.query("dayPlans").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", copy.workspaceId).eq("publicId", "p")).unique())!;
    expect(plan.focusIndexed).toBe(true);
    const memberships = await db.query("dayPlanFocusTasks").collect();
    expect(memberships.map(row => row.planId)).toEqual([plan._id, plan._id]);
    expect(new Set(memberships.map(row => row.taskId))).toEqual(new Set(plan.focusTaskIds));
    expect(plan.focusTaskIds).not.toContain(a);
    expect(await readBackup(db, (await db.get("workspaces", copy.workspaceId))!)).toEqual(payload);
  });
});

test("legacy lookup and backfill agree across midnight, workspace, publication and focus changes", async () => {
  const t = testBackend();
  const now = Date.parse("2030-01-05T07:00:00Z");
  await t.run(async ({ db }) => {
    const ws = await insertWorkspace(db, "local");
    const other = await insertWorkspace(db, "elsewhere");
    const a = await db.insert("tasks", taskRecord(ws, "a"));
    const b = await db.insert("tasks", taskRecord(ws, "b"));
    const base = { workspaceId: ws, ...recordVersion, source: "manual" as const, timezone: "America/Los_Angeles",
      localDate: "2030-01-04", focusTaskIds: [a], publishedAt: 1 };
    const west = await db.insert("dayPlans", { ...base, publicId: "west" });
    await db.insert("dayPlans", { ...base, publicId: "east", timezone: "America/Chicago" });
    await db.insert("dayPlans", { ...base, publicId: "draft", publishedAt: undefined });
    await db.insert("dayPlans", { ...base, workspaceId: other, publicId: "foreign" });
    const affected = (task = a, instant = now) => publishedFocusPlansForTask(db, ws, task, instant)
      .then(plans => plans.map(p => p._id));
    expect(await affected()).toEqual([west]);
    expect(await backfillPlanFocus(db, ws)).toEqual({ updated: 3 });
    expect(await backfillPlanFocus(db, ws)).toEqual({ updated: 0 });
    expect(await affected()).toEqual([west]);
    expect(await affected(a, now + 3_600_000)).toEqual([]);
    const key = { _id: west, workspaceId: ws, localDate: base.localDate };
    await updateFocusMemberships(db, key, [a], [a, b, b]);
    const rows = () => db.query("dayPlanFocusTasks").withIndex("by_workspace_task_date_plan", q =>
      q.eq("workspaceId", ws).eq("taskId", b)).collect();
    const original = await rows();
    expect(original).toHaveLength(1);
    await updateFocusMemberships(db, key, [a, b, b], [b]);
    await db.patch(west, { focusTaskIds: [b] });
    expect(await affected()).toEqual([]);
    expect(await affected(b)).toEqual([west]);
    expect(await rows()).toEqual(original);
  });
});

test("excess legacy candidates fail closed until a workspace backfill narrows the lookup", async () => {
  const t = testBackend();
  const now = Date.parse("2030-01-01T00:00Z");
  const { ws, task, wanted } = await t.run(async ({ db }) => {
    const ws = await insertWorkspace(db, "legacy");
    const task = await db.insert("tasks", taskRecord(ws, "selected"));
    const base = { workspaceId: ws, ...recordVersion, source: "manual" as const, timezone: "UTC", publishedAt: 1 };
    for (let i = 0; i < 512; i++) {
      const localDate = new Date(now + i * 86_400_000).toISOString().slice(0, 10);
      await db.insert("dayPlans", { ...base, publicId: String(i), localDate, focusTaskIds: [] });
    }
    const wanted = await db.insert("dayPlans", { ...base, publicId: "last", localDate: "2032-01-01", focusTaskIds: [task] });
    return { ws, task, wanted };
  });
  const read = () => t.run(({ db }) => publishedFocusPlansForTask(db, ws, task, now));
  await expect(read()).rejects.toThrow(/TASK_PLAN_REVIEW_LIMIT/);
  expect(await t.run(({ db }) => backfillPlanFocus(db, ws))).toEqual({ updated: 32 });
  expect((await read()).map(p => p._id)).toEqual([wanted]);
});

test("indexed focus refuses an incomplete result, and elapsed dates do not use the read budget", async () => {
  const t = testBackend();
  const now = Date.parse("2030-01-01T12:00Z");
  await t.run(async ({ db }) => {
    const ws = await insertWorkspace(db, "indexed");
    const task = await db.insert("tasks", taskRecord(ws, "selected"));
    for (let i = 0; i < 513; i++) {
      const localDate = new Date(now + i * 86_400_000).toISOString().slice(0, 10);
      const id = await db.insert("dayPlans", { workspaceId: ws, ...recordVersion, publicId: String(i),
        source: "manual", publishedAt: 1, timezone: "UTC", localDate, focusTaskIds: [task], focusIndexed: true });
      await updateFocusMemberships(db, { workspaceId: ws, localDate, _id: id }, [], [task]);
    }
    await expect(publishedFocusPlansForTask(db, ws, task, now)).rejects.toThrow(/TASK_PLAN_REVIEW_LIMIT/);
    expect(await publishedFocusPlansForTask(db, ws, task, now + 512 * 86_400_000)).toHaveLength(1);
  });
});

test("a dense portable restore keeps surplus memberships readable and the archive identical", async () => {
  const t = testBackend();
  await t.run(async ({ db }) => {
    const ws = await insertWorkspace(db, "archive");
    const original = (await db.get("workspaces", ws))!;
    const taskIds = [];
    for (let i = 0; i < 24; i++) taskIds.push(await db.insert("tasks", taskRecord(ws, "task-" + i)));
    for (let i = 0; i < 24; i++) {
      await db.insert("dayPlans", { workspaceId: ws, ...recordVersion, source: "manual", timezone: "UTC", publishedAt: 1,
        publicId: "p" + i, localDate: "2030-01-" + String(i + 1).padStart(2, "0"), focusTaskIds: taskIds });
    }
    const payload = await readBackup(db, original);
    const { workspaceId } = await writeBackup(db, original.ownerId, payload);
    const restored = (await db.get("workspaces", workspaceId))!;
    const selected = (await db.query("tasks").withIndex("by_workspace_public_id", q =>
      q.eq("workspaceId", workspaceId).eq("publicId", "task-0")).unique())!;
    const read = () => publishedFocusPlansForTask(db, workspaceId, selected._id, Date.parse("2030-01-01T00:00Z"));
    expect(await db.query("dayPlanFocusTasks").collect()).toHaveLength(504);
    expect(await read()).toHaveLength(24);
    expect(await readBackup(db, restored)).toEqual(payload);
    expect(await backfillPlanFocus(db, workspaceId)).toEqual({ updated: 3 });
    expect(await read()).toHaveLength(24);
    expect(await readBackup(db, restored)).toEqual(payload);
  });
});

test("backfill can advance a native plan with more focus tasks than the per-call budget", async () => {
  const t = testBackend();
  const { ws, id, tasks } = await t.run(async ({ db }) => {
    const ws = await insertWorkspace(db, "large-focus");
    const tasks = [];
    for (let i = 0; i < 520; i++) tasks.push(await db.insert("tasks", taskRecord(ws, String(i))));
    const id = await db.insert("dayPlans", { workspaceId: ws, ...recordVersion, localDate: "2030-01-01", timezone: "UTC",
      publicId: "big", source: "manual", publishedAt: 1, focusTaskIds: tasks });
    return { ws, id, tasks };
  });
  const fill = () => t.run(({ db }) => backfillPlanFocus(db, ws));
  expect(await fill()).toEqual({ updated: 1 });
  const partial = await t.run(({ db }) => db.get(id));
  expect(partial).toMatchObject({ focusIndexCount: 512 });
  expect(partial?.focusIndexed).toBeUndefined();
  const read = (task: typeof tasks[number]) => t.run(({ db }) =>
    publishedFocusPlansForTask(db, ws, task, Date.parse("2030-01-01T12:00Z")));
  expect(await read(tasks[0])).toHaveLength(1);
  expect(await read(tasks[519])).toHaveLength(1);
  await t.run(async ({ db }) => {
    const previous = (await db.get(id))!;
    await replacePublishedFocus(db, previous, previous, [tasks[519], tasks[519], ...tasks.slice(2, 519)]);
    expect((await db.get(id))?.focusIndexCount).toBe(512);
  });
  expect(await read(tasks[0])).toEqual([]);
  expect(await read(tasks[518])).toHaveLength(1);
  expect(await fill()).toEqual({ updated: 1 });
  expect(await fill()).toEqual({ updated: 0 });
  expect(await t.run(({ db }) => db.get(id))).toMatchObject({ focusIndexed: true });
  expect(await read(tasks[519])).toHaveLength(1);
  expect(await t.run(({ db }) => db.query("dayPlanFocusTasks").collect())).toHaveLength(518);
  await t.run(async ({ db }) => {
    const previous = (await db.get(id))!;
    await replacePublishedFocus(db, previous, previous, [...previous.focusTaskIds, tasks[0]]);
    expect((await db.get(id))?.focusIndexed).toBe(true);
  });
  expect(await read(tasks[0])).toHaveLength(1);
});
