import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { addLocalDays, zonedClock } from "../convex/model/calendarTime";
import schema from "../convex/schema";
import { insertProject, insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const timezone = "America/Chicago";
const today = zonedClock(timezone).date(Date.now());
const tomorrow = addLocalDays(today, 1);
const yesterday = addLocalDays(today, -1);
const after = (...dependsOn: string[]) => ({ milestone: false, dependsOn });

async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/agentPlanningContext.ts": () => import("../convex/agentPlanningContext"),
  } });
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "work");
    const { ownerId } = (await db.get(workspaceId))!;
    await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    const prefs = await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "prefs", ...recordVersion,
      timezone, workHours: [], breaks: [], bufferMinutes: 0, notificationSettings: { enabled: false, native: false, webPush: false },
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true, discretionaryMinutes: 0,
        excludedTaskPublicIds: ["excluded"], excludedProjectPublicIds: ["private-project"] }, importFilters: [] });
    return { workspaceId, ownerId, prefs };
  });
  const owner = t.withIdentity({ subject: ids.ownerId });
  const read = () => owner.query(anyApi.agenda.nextUp, { workspaceId: ids.workspaceId, localDate: today });
  return { t, ...ids, read };
}

test("P1 leads a list of eligible actions, with deadlines, last prerequisites, priority and progress in order", async () => {
  const { t, workspaceId: w, read } = await fixture();
  const urgent = await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(w, "first", { rank: -100 }));
    await db.insert("tasks", taskRecord(w, "paused", { status: "in_progress", priority: "high" }));
    await db.insert("tasks", taskRecord(w, "parent", { priority: "none" }));
    await db.insert("tasks", taskRecord(w, "child-a", { timeline: after("parent", "done") }));
    await db.insert("tasks", taskRecord(w, "done", { status: "done" }));
    await db.insert("tasks", taskRecord(w, "child-b", { timeline: after("parent") }));
    await db.insert("tasks", taskRecord(w, "later", { timeline: after("parent", "missing") }));
    await db.insert("tasks", taskRecord(w, "due", { deadline: { kind: "date", date: tomorrow } }));
    const id = await db.insert("tasks", taskRecord(w, "uart", { priority: "urgent" }));
    for (let n = 0; n < 12; n++) await db.insert("taskSteps", { workspaceId: w, taskId: id, publicId: "step-" + n,
      ...recordVersion, title: "Check " + n, rank: n, completed: n < 10 });
    return id;
  });
  const result = await read();
  expect(result).toMatchObject({ localDate: today, timezone, partial: false, eligibleCount: 5, heldCount: 3 });
  expect(result.recommendations.map((r: { publicId: string }) => r.publicId)).toEqual(["uart", "due", "parent", "paused", "first"]);
  expect(result.recommendations[0]).toMatchObject({ nextStep: { publicId: "step-10", title: "Check 10" } });
  expect(result.recommendations[2].unlocks).toBe(2);
  await t.run(({ db }) => db.patch(urgent, { status: "waiting", waitingReason: "Physical readback" }));
  const held = await read();
  expect(held.recommendations[0].publicId).toBe("due");
  expect(held.holds[0]).toMatchObject({ kind: "waiting", reason: "Physical readback", tasks: [{ publicId: "uart" }] });
  await t.run(({ db }) => db.patch(urgent, { status: "done" }));
  expect((await read()).heldCount).toBe(3);
});

test("the app and Dot agree after a P1 change, a manual takeover and a handback", async () => {
  const { t, workspaceId: w, ownerId, prefs, read } = await fixture();
  const auth = { workspacePublicId: "work", tokenHash: "d".repeat(64) };
  const controller = await t.run(async ({ db }) => {
    await db.insert("agentCredentials", { workspaceId: w, userId: ownerId, label: "Test Dot", publicId: "dot",
      scopes: ["planning:read"], tokenHash: auth.tokenHash, expiresAt: Date.now() + 60_000, ...recordVersion });
    await db.insert("tasks", taskRecord(w, "assembly", { priority: "high" }));
    return db.insert("tasks", taskRecord(w, "controller", { priority: "low" }));
  });
  async function expectFirst(id: string) {
    const app = await read();
    const dot = await t.query(anyApi.agentPlanningContext.nextUp, auth);
    expect(dot).toEqual({ workspacePublicId: "work", ...app });
    expect(app.recommendations[0].publicId).toBe(id);
  }
  await expectFirst("assembly");
  await t.run(({ db }) => db.patch(controller, { priority: "urgent", revision: 2 }));
  await expectFirst("controller");
  const policy = await t.run(async ({ db }) => (await db.get(prefs))!.autonomyPolicy);
  await t.run(({ db }) => db.patch(prefs, { autonomyPolicy: { ...policy, excludedTaskPublicIds: ["controller"] } }));
  await expectFirst("assembly");
  await t.run(({ db }) => db.patch(prefs, { autonomyPolicy: policy }));
  await expectFirst("controller");
  expect(await t.run(({ db }) => db.get(controller))).toMatchObject({ status: "ready", revision: 2 });
});

test("a blocked P1 raises available prerequisites through a chain without changing priorities or overriding a wait", async () => {
  const { t, workspaceId: w, read } = await fixture();
  const ids = await t.run(async ({ db }) => {
    const base = await db.insert("tasks", taskRecord(w, "base", { priority: "low" }));
    const middle = await db.insert("tasks", taskRecord(w, "middle", { timeline: after("base") }));
    await db.insert("tasks", taskRecord(w, "urgent", { priority: "urgent", timeline: after("middle") }));
    await db.insert("tasks", taskRecord(w, "due", { deadline: { kind: "date", date: today } }));
    return { base, middle };
  });
  expect((await read()).recommendations[0]).toMatchObject({
    publicId: "base", neededForP1: true, priority: "low", unlocks: 1,
  });
  await t.run(({ db }) => db.patch(ids.middle, { status: "waiting" }));
  expect((await read()).recommendations[0].publicId).toBe("due");
  await t.run(async ({ db }) => {
    await db.patch(ids.middle, { status: "ready" });
    await db.patch(ids.base, { status: "done" });
  });
  expect((await read()).recommendations[0]).toMatchObject({ publicId: "middle", neededForP1: true });
  await t.run(({ db }) => db.patch(ids.middle, { status: "done" }));
  expect((await read()).recommendations[0].publicId).toBe("urgent");
});

test("scope and workspace boundaries hold even for urgent tasks and dependency names", async () => {
  const { t, workspaceId: w, read, prefs } = await fixture();
  const project = await t.run(async ({ db }) => {
    const other = await insertWorkspace(db, "other");
    const projectId = await insertProject(db, w, "allowed");
    const archived = await insertProject(db, w, "archived");
    await db.patch(archived, { archivedAt: 1 });
    await db.insert("tasks", taskRecord(other, "absent", { status: "done" }));
    await db.insert("tasks", taskRecord(w, "excluded", { priority: "urgent" }));
    await db.insert("tasks", taskRecord(w, "hidden", { projectId: await insertProject(db, w, "private-project") }));
    await db.insert("tasks", taskRecord(w, "old", { projectId: archived }));
    await db.insert("tasks", taskRecord(w, "unknown", { timeline: after("absent") }));
    await db.insert("tasks", taskRecord(w, "new", { timeline: after("excluded") }));
    await db.insert("tasks", taskRecord(w, "mine", { projectId }));
    await db.insert("tasks", taskRecord(w, "unassigned"));
    await db.insert("tasks", taskRecord(w, "mirror", { tracksPullRequest: true }));
    for (const status of ["done", "archived", "inbox"] as const)
      await db.insert("tasks", taskRecord(w, status, { status, priority: "urgent" }));
    return projectId;
  });
  expect(await read()).toMatchObject({ eligibleCount: 2, heldCount: 2 });
  expect(JSON.stringify(await read())).not.toMatch(/excluded|absent|hidden|private-project|mirror|old-project/);
  await t.run(async ({ db }) => {
    const policy = (await db.get(prefs))!.autonomyPolicy;
    await db.patch(prefs, { autonomyPolicy: { ...policy, scope: { kind: "projects", projectPublicIds: ["allowed"] } } });
  });
  expect(await read()).toMatchObject({ eligibleCount: 1, heldCount: 0, recommendations: [{ publicId: "mine" }] });
  expect(JSON.stringify(await read())).not.toContain(project);
  await expect(t.query(anyApi.agenda.nextUp, { workspaceId: w, localDate: today })).rejects.toThrow("UNAUTHENTICATED");
  const outsider = await t.run(({ db }) => db.insert("users", {}));
  await expect(t.withIdentity({subject: outsider}).query(anyApi.agenda.nextUp,
    { workspaceId: w, localDate: today })).rejects.toThrow("WORKSPACE_UNAVAILABLE");
});

test("never promotes waits, cycles, missing or archived dependencies, ambiguous starts or future work", async () => {
  const { t, workspaceId: w, read } = await fixture();
  const parent = await t.run(async ({ db }) => {
    for (let n = 0; n < 6; n++) await db.insert("tasks", taskRecord(w, "child-" + n, {
      status: "waiting", waitingReason: "Waiting for the combined change to merge", followUpDate: yesterday }));
    await db.insert("tasks", taskRecord(w, "cycle-a", { timeline: after("cycle-b") }));
    await db.insert("tasks", taskRecord(w, "cycle-b", { timeline: after("cycle-a") }));
    await db.insert("tasks", taskRecord(w, "plan", { plannedDate: tomorrow, priority: "urgent" }));
    await db.insert("tasks", taskRecord(w, "start", { timeline: { ...after(), start: tomorrow } }));
    await db.insert("tasks", taskRecord(w, "unclear", { tags: ["start: " + yesterday, "start: " + tomorrow] }));
    await db.insert("tasks", taskRecord(w, "dependent", { tags: ["depends-on: prerequisite"] }));
    return db.insert("tasks", taskRecord(w, "prerequisite", { status: "archived" }));
  });
  const result = await read();
  expect(result).toMatchObject({ recommendations: [], heldCount: 12 });
  expect(result.holds.find((h: { kind: string }) => h.kind === "waiting")).toMatchObject({ count: 6, followUpDue: true });
  await t.run(({ db }) => db.patch(parent, { status: "done" }));
  expect((await read()).recommendations).toMatchObject([{ publicId: "dependent" }]);
});

test("uses the planner day for instants and flags suspect legacy deadlines without promoting them", async () => {
  const { t, workspaceId: w, read } = await fixture();
  await t.run(async ({ db }) => {
    await db.insert("tasks", taskRecord(w, "legacy", { source: { kind: "legacy", source: "manual" },
      deadline: { kind: "instant", at: 1 }, priority: "low" }));
    await db.insert("tasks", taskRecord(w, "local", {
      deadline: { kind: "instant", at: Date.parse(tomorrow + "T03:00Z") }, priority: "low" }));
    await db.insert("tasks", taskRecord(w, "high", { priority: "high" }));
  });
  expect((await read()).recommendations).toMatchObject([
    { publicId: "local", due: today }, { publicId: "high" }, { publicId: "legacy", checkDeadline: true },
  ]);
});

test("bounded reads mark partial results and find a P1 beyond the board slice", async () => {
  const { t, workspaceId: w, read } = await fixture();
  await t.run(async ({ db }) => {
    for (let n = 0; n < 60; n++) await db.insert("tasks", taskRecord(w, "regular-" + n, { rank: n }));
    await db.insert("tasks", taskRecord(w, "urgent", { rank: 100, priority: "urgent" }));
  });
  const snapshot = await read();
  expect(snapshot.partial).toBe(true);
  expect(snapshot.recommendations[0].publicId).toBe("urgent");
  expect(snapshot.recommendations).toHaveLength(5);
  expect(await read()).toEqual(snapshot);
  expect(await t.run(({ db }) => db.query("activityEvents").collect())).toEqual([]);
});

test("today's plans and overdue follow-ups can surface beyond a long queue without releasing holds", async () => {
  const { t, workspaceId: w, read } = await fixture();
  await t.run(async ({ db }) => {
    for (let rank = 0; rank < 25; rank++) {
      await db.insert("tasks", taskRecord(w, "wait-" + rank, { rank, status: "waiting" }));
      await db.insert("tasks", taskRecord(w, "other-" + rank, { rank }));
    }
    await db.insert("tasks", taskRecord(w, "follow-up", { status: "waiting", rank: 50, followUpDate: yesterday }));
    await db.insert("tasks", taskRecord(w, "planned", { plannedDate: today, rank: 50 }));
  });
  const result = await read();
  expect(result.partial).toBe(true);
  expect(result.recommendations[0].publicId).toBe("planned");
  expect(result.holds[0]).toMatchObject({ followUpDue: true, tasks: [{ publicId: "follow-up" }] });
});

test("a buried P1 can pull a prerequisite into the sample only after its scope and blockers are checked", async () => {
  const { t, workspaceId: w, read } = await fixture();
  const root = await t.run(async ({ db }) => {
    for (let n = 0; n < 25; n++) await db.insert("tasks", taskRecord(w, "other-" + n, { rank: n }));
    await db.insert("tasks", taskRecord(w, "goal", { priority: "urgent", rank: 30, timeline: after("compile", "excluded") }));
    await db.insert("tasks", taskRecord(w, "excluded", { rank: 31 }));
    await db.insert("tasks", taskRecord(w, "compile", { rank: 32, timeline: after("prepare") }));
    return db.insert("tasks", taskRecord(w, "prepare", { rank: 33, priority: "low" }));
  });
  const result = await read();
  expect(result.partial).toBe(true);
  expect(result.recommendations[0]).toMatchObject({ publicId: "prepare", neededForP1: true });
  expect(JSON.stringify(result)).not.toContain("excluded");
  await t.run(({ db }) => db.patch(root, { status: "waiting" }));
  expect((await read()).recommendations[0].publicId).toBe("other-0");
});

test("bounded predecessor checks prioritize P1s and never release an unverified task", async () => {
  const { t, workspaceId: w, read } = await fixture();
  await t.run(async ({ db }) => {
    for (let n = 0; n < 9; n++) {
      const refs = Array.from({ length: 4 }, (_, i) => "prerequisite-" + n + "-" + i);
      for (const id of refs) await db.insert("tasks", taskRecord(w, id, { status: "done" }));
      await db.insert("tasks", taskRecord(w, "task-" + n, { rank: n, timeline: after(...refs), priority: n === 8 ? "urgent" : "low" }));
    }
  });
  const result = await read();
  expect(result).toMatchObject({ partial: true, eligibleCount: 8, heldCount: 1 });
  expect(result.recommendations[0].publicId).toBe("task-8");
  expect(result.holds[0]).toMatchObject({ kind: "dependency", tasks: [{ publicId: "task-7" }] });
});
