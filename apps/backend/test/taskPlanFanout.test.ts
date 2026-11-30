import { expect, test } from "vitest";
import { publishedPlansForDenseTask } from "../convex/model/taskPlanFanout";
import { insertWorkspace, recordVersion, taskRecord, testBackend } from "./fixtures";

const day = 86_400_000;
const start = Date.parse("2030-01-03T00:00:00Z");
const now = start - 2 * day;

async function fixture() {
  const t = testBackend();
  const { workspaceId, taskId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "dense");
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "task"));
    return { workspaceId, taskId };
  });
  const plan = (localDate: string, timezone = "UTC", published = true) => t.run(({ db }) => db.insert("dayPlans", {
    workspaceId, publicId: `${localDate}-${timezone}`, ...recordVersion, localDate, timezone, source: "manual",
    focusTaskIds: [], publishedAt: published ? now : undefined,
  }));
  const affected = () => t.run(({ db }) => publishedPlansForDenseTask(db, workspaceId, taskId, now));
  return { t, workspaceId, taskId, plan, affected };
}

test("dense lookup finds remote-date ownership and plan-zone overlap beyond 128 blocks", async () => {
  const f = await fixture();
  const owner = await f.plan("2030-01-20");
  const overlap = await f.plan("2030-01-02", "America/Los_Angeles");
  await f.plan("2030-01-04"); // The long block ends exactly at this day's midnight.
  await f.t.run(async ({ db }) => {
    for (let i = 0; i < 140; i++) {
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: `block-${i}`,
        ...recordVersion, localDate: "2030-01-01", timezone: "UTC", startAt: now + i, endAt: now + i + 1,
        origin: "manual", locked: true });
    }
    await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: "last", ...recordVersion,
      localDate: "2030-01-03", timezone: "UTC", startAt: start + 1000, endAt: start + day, planId: owner,
      origin: "manual", locked: true });
  });
  expect(new Set((await f.affected()).map(plan => plan._id))).toEqual(new Set([owner, overlap]));
});

test("unpublished days do not consume capacity and elapsed ownership is excluded", async () => {
  const f = await fixture();
  const owner = await f.plan("2030-01-01");
  await f.t.run(async ({ db }) => {
    for (let i = 0; i < 100; i++) {
      const date = new Date(start - (i + 3) * day).toISOString().slice(0, 10);
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: date, ...recordVersion,
        localDate: date, timezone: "UTC", source: "manual", focusTaskIds: [] });
    }
    await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: "elapsed", ...recordVersion,
      planId: owner, localDate: "2029-12-31", timezone: "UTC", startAt: now - 1000, endAt: now,
      origin: "manual", locked: true });
  });
  expect(await f.affected()).toEqual([]);
});

test("published-day overflow aborts the caller's mutation atomically", async () => {
  const f = await fixture();
  await f.t.run(async ({ db }) => {
    for (let i = 0; i < 33; i++) {
      const date = new Date(start + i * day).toISOString().slice(0, 10);
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: date, ...recordVersion,
        localDate: date, timezone: "UTC", source: "manual", publishedAt: now, focusTaskIds: [] });
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: `block-${i}`,
        ...recordVersion, localDate: date, timezone: "UTC", startAt: start + i * day, endAt: start + i * day + 1,
        origin: "manual", locked: true });
    }
  });
  await expect(f.t.run(async ({ db }) => {
    await db.patch(f.taskId, { revision: 2 });
    await publishedPlansForDenseTask(db, f.workspaceId, f.taskId, now);
  })).rejects.toMatchObject({ data: expect.objectContaining({ code: "TASK_PLAN_REVIEW_LIMIT" }) });
  expect((await f.t.run(({ db }) => db.get(f.taskId)))?.revision).toBe(1);
});

test("513 future blocks ignore historical published plans and retain a remote-date owner", async () => {
  const f = await fixture();
  const owner = await f.plan("2031-03-01");
  const elapsedOwner = await f.plan("2031-03-02");
  const nearby = await f.plan("2030-01-02", "America/Los_Angeles");
  await f.t.run(async ({ db }) => {
    for (let i = 0; i < 48; i++) {
      const localDate = new Date(start - (100 + i) * day).toISOString().slice(0, 10);
      await db.insert("dayPlans", { workspaceId: f.workspaceId, publicId: localDate, ...recordVersion,
        localDate, timezone: "UTC", source: "manual", focusTaskIds: [], publishedAt: now });
    }
    for (let i = 0; i < 513; i++) {
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: `dense-${i}`,
        ...recordVersion, localDate: "2030-01-03", timezone: "UTC", startAt: start + i, endAt: start + i + 1,
        origin: "manual", locked: true, planId: i === 512 ? owner : undefined });
    }
    for (const planId of [owner, elapsedOwner]) {
      await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId,
        publicId: `elapsed-${planId}`, ...recordVersion, localDate: "2029-12-31", timezone: "UTC",
        startAt: now - 10, endAt: now, origin: "manual", locked: true, planId });
    }
  });
  expect(new Set((await f.affected()).map(plan => plan._id))).toEqual(new Set([nearby, owner]));
});

test("a restored long block can cover an earlier day while remaining active now", async () => {
  const f = await fixture();
  const olderDay = await f.plan("2029-12-03");
  await f.plan("2029-12-01");
  await f.t.run(({ db }) => db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId,
    publicId: "restored", ...recordVersion, localDate: "2029-12-02", timezone: "UTC",
    startAt: Date.parse("2029-12-02T00:00:00Z"), endAt: now + 1, origin: "manual", locked: false }));
  expect((await f.affected()).map(plan => plan._id)).toEqual([olderDay]);
});

test("the endpoint scan budget is shared across published days", async () => {
  const f = await fixture();
  await f.plan("2030-01-03");
  await f.t.run(async ({ db }) => {
    // Both endpoint lists have 80 candidates for each gap. Either gap by itself fits.
    for (const offset of [-day, 3 * day]) {
      for (let i = 0; i < 80; i++) {
        const startAt = start + offset + i;
        await db.insert("timeBlocks", { workspaceId: f.workspaceId, taskId: f.taskId, publicId: `gap-${startAt}`,
          ...recordVersion, localDate: new Date(startAt).toISOString().slice(0, 10), timezone: "UTC",
          startAt, endAt: startAt + 1, origin: "manual", locked: true });
      }
    }
  });
  expect(await f.affected()).toEqual([]);
  await f.plan("2030-01-04");
  await expect(f.affected()).rejects.toMatchObject({ data: expect.objectContaining({ code: "TASK_PLAN_REVIEW_LIMIT" }) });
});
