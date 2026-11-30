import { expect, test } from "vitest";
import { applyTaskDomainCommand, type TaskDomainCommand } from "../convex/model/taskDomain";
import { taskByPublicId } from "../convex/model/reads";
import { runOperation } from "../convex/model/operations";
import { insertProject, insertWorkspace, recordVersion, taskRecord, testBackend } from "./fixtures";

async function fixture() {
  const t = testBackend();
  const workspaceId = await t.run(({ db }) => insertWorkspace(db, "planner"));
  const apply = (command: TaskDomainCommand, options?: { undo?: boolean }) =>
    t.run(({ db }) => applyTaskDomainCommand(db, workspaceId, command, options));
  const read = (publicId: string) => t.run(({ db }) => taskByPublicId(db, workspaceId, publicId));
  const tasks = () => t.run(({ db }) => db.query("tasks").collect());
  return { t, workspaceId, apply, read, tasks };
}

test("completing imported weekly work creates one ready task from the saved fields and planned date", async () => {
  const { t, workspaceId, apply, read, tasks } = await fixture();
  const { projectId, laneId } = await t.run(async ({ db }) => {
    const projectId = await insertProject(db, workspaceId, "project");
    const laneId = await db.insert("lanes", { workspaceId, publicId: "lane", projectId, name: "Doing",
      rank: 0, isDefault: false, ...recordVersion });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "weekly", { status: "waiting", plannedDate: "2024-02-26",
      title: "Weekly bills", description: "Review statements", projectId, laneId, rank: 5, rankTieBreak: 9,
      priority: "high", estimateMinutes: 20, tags: ["finance"], source: { kind: "legacy", source: "v1" },
      deadline: { kind: "date", date: "2024-02-29" }, waitingReason: "approval", waitingPerson: "accountant",
      followUpDate: "2024-02-27" }));
    const related = { workspaceId, taskId, ...recordVersion };
    await db.insert("taskSteps", { ...related, publicId: "step", title: "Review balance", completed: true, rank: 1 });
    await db.insert("reminders", { ...related, publicId: "reminder", title: "Statement due", priority: "normal",
      dueAt: 1000, timezone: "UTC", state: "pending" });
    await db.insert("timeBlocks", { ...related, publicId: "block", startAt: 1000, endAt: 61000,
      localDate: "1970-01-01", timezone: "UTC", origin: "manual", locked: true });
    await db.insert("externalLinks", { ...related, publicId: "link", provider: "url", relationship: "reference",
      canonicalUrl: "https://example.invalid/statement" });
    return { projectId, laneId };
  });
  const relatedRows = () => t.run(({ db }) => Promise.all(
    (["taskSteps", "reminders", "timeBlocks", "externalLinks"] as const).map(table => db.query(table).collect()),
  ));
  const originalRelations = await relatedRows();
  await apply({ kind: "task.update", publicId: "weekly", expectedRevision: 1, patch: { repeat: "weekly" } });
  const command = { kind: "task.update", publicId: "weekly", expectedRevision: 2,
    patch: { status: "done", title: "Reconcile bills", plannedDate: "2024-02-29" } } as const;
  const attempts = await Promise.allSettled([apply(command), apply(command)]);
  const rejected = attempts.filter(result => result.status === "rejected");
  expect(rejected).toHaveLength(1);
  expect(String(rejected[0].reason)).toContain("REVISION_CONFLICT");
  const success = attempts.find(result => result.status === "fulfilled");
  const child = success?.value.createdSuccessor;
  expect(child?.publicId).toBeTruthy();
  expect(child?.publicId).not.toBe("weekly");
  expect(await read("weekly")).toMatchObject({ status: "done", revision: 3, repeat: "weekly",
    deadline: { kind: "date", date: "2024-02-29" }, repeatSuccessorPublicId: child!.publicId });
  expect(child).toMatchObject({ status: "ready", repeat: "weekly", plannedDate: "2024-03-07", revision: 1,
    title: "Reconcile bills", description: "Review statements", projectId, laneId, rank: 5, priority: "high",
    estimateMinutes: 20, tags: ["finance"] });
  for (const field of ["deadline", "waitingPerson", "waitingReason", "followUpDate", "completedAt", "source",
    "rankTieBreak", "repeatSuccessorPublicId"]) expect(child).not.toHaveProperty(field);
  await apply({ kind: "task.archive", publicId: child!.publicId, expectedRevision: 1 });
  await apply({ kind: "task.reopen", publicId: "weekly", expectedRevision: 3 });
  await expect(apply({ kind: "task.update", publicId: "weekly", expectedRevision: 4, patch: { repeat: null } }))
    .rejects.toThrow(/INVALID_STATE/);
  expect((await apply({ ...command, expectedRevision: 4 })).createdSuccessor).toBeUndefined();
  await apply({ kind: "task.archive", publicId: "weekly", expectedRevision: 5 });
  await apply({ kind: "task.restore", publicId: "weekly", expectedRevision: 6 });
  await apply({ kind: "task.update", publicId: "weekly", expectedRevision: 7, patch: { description: "History" } });
  expect(await read(child!.publicId)).toMatchObject({ status: "archived", revision: 2 });
  expect(await tasks()).toHaveLength(2);
  expect(await relatedRows()).toEqual(originalRelations);
});

test("daily successors roll over year boundaries and may stop their own series", async () => {
  const { apply, read, tasks } = await fixture();
  await apply({ kind: "task.create", publicId: "daily", title: "Check", repeat: "daily", plannedDate: "2026-12-31" });
  const complete = await apply({ kind: "task.update", publicId: "daily", expectedRevision: 1, patch: { status: "done" } });
  const child = complete.createdSuccessor!;
  expect(child).toMatchObject({ repeat: "daily", plannedDate: "2027-01-01" });
  await expect(apply({ kind: "task.update", publicId: child.publicId, expectedRevision: 1,
    patch: { plannedDate: null } })).rejects.toThrow(/INVALID_ARGUMENT/);
  await apply({ kind: "task.update", publicId: child.publicId, expectedRevision: 1,
    patch: { repeat: null, plannedDate: null, status: "done" } });
  expect(await read(child.publicId)).not.toHaveProperty("repeat");
  await apply({ kind: "task.update", publicId: child.publicId, expectedRevision: 2,
    patch: { repeat: "daily", plannedDate: "2027-01-01", status: "ready" } }, { undo: true });
  expect(await read(child.publicId)).toMatchObject({ status: "ready", repeat: "daily", plannedDate: "2027-01-01" });
  expect(await tasks()).toHaveLength(2);
});

test("retrying the completion operation returns the original receipt and exposes only its public result", async () => {
  const { t, workspaceId, apply, tasks } = await fixture();
  await apply({ kind: "task.create", publicId: "chain", title: "Check stock", plannedDate: "2028-02-28" });
  const command = { kind: "task.update", publicId: "chain", expectedRevision: 1,
    patch: { status: "done", repeat: "daily" } } as const;
  const operationId = crypto.randomUUID();
  const complete = () => t.run(async ({ db }) => {
    const workspace = (await db.get("workspaces", workspaceId))!;
    return runOperation(db, { workspace, actor: { kind: "user", userId: workspace.ownerId }, origin: "app",
      operationId, action: command.kind, expectedRevision: 1, targetPublicId: "chain", input: command },
    () => applyTaskDomainCommand(db, workspaceId, command));
  });
  const receipt = await complete();
  expect(receipt).not.toHaveProperty("createdSuccessor");
  expect(await complete()).toEqual(receipt);
  const stored = await tasks();
  expect(stored).toHaveLength(2);
  expect(stored.find(task => task.publicId !== "chain")).toMatchObject({ plannedDate: "2028-02-29", repeat: "daily" });
});

test("repeat needs an active user-managed task and a planned date", async () => {
  const { t, workspaceId, apply } = await fixture();
  for (const fields of [{}, { status: "done", plannedDate: "2026-01-01" }] as const) {
    await expect(apply({ kind: "task.create", publicId: "ineligible", title: "Invalid", repeat: "weekly", ...fields }))
      .rejects.toThrow(/INVALID_/);
  }
  await t.run(async ({ db }) => {
    const userId = (await db.get("workspaces", workspaceId))!.ownerId;
    const connectionId = await db.insert("integrationConnections", { workspaceId, publicId: "linear", userId,
      provider: "linear", state: "active", accountId: "test", scopeIds: [], ...recordVersion });
    for (const status of ["archived", "done", "ready"] as const) await db.insert("tasks",
      taskRecord(workspaceId, status, { status, plannedDate: "2026-01-01",
        ...(status === "ready" && { source: { kind: "integration", connectionId } }) }));
  });
  for (const publicId of ["archived", "done", "ready"]) {
    await expect(apply({ kind: "task.update", publicId, expectedRevision: 1, patch: { repeat: "daily" } }))
      .rejects.toThrow(/INVALID_/);
  }
});

test("date overflow rolls back completion and undo can restore done without generating", async () => {
  const { apply, read, tasks } = await fixture();
  await apply({ kind: "task.create", publicId: "edge", title: "Edge", repeat: "weekly", plannedDate: "9999-12-28" });
  const done = { kind: "task.update", publicId: "edge", expectedRevision: 1, patch: { status: "done" } } as const;
  await expect(apply(done)).rejects.toThrow(/INVALID_ARGUMENT/);
  expect(await read("edge")).toMatchObject({ status: "inbox", revision: 1 });
  expect((await apply(done, { undo: true })).createdSuccessor).toBeUndefined();
  expect(await read("edge")).not.toHaveProperty("repeatSuccessorPublicId");
  expect(await tasks()).toHaveLength(1);
});

test("an archived occurrence keeps its cadence and a repeat date must be usable by the calendar", async () => {
  const { apply, read } = await fixture();
  await expect(apply({ kind: "task.create", publicId: "invalid-date", title: "Invalid date",
    plannedDate: "0000-01-01", repeat: "daily" })).rejects.toThrow(/INVALID_ARGUMENT/);
  await apply({ kind: "task.create", publicId: "inspection", title: "Inspect", plannedDate: "2030-01-01", repeat: "weekly" });
  await apply({ kind: "task.archive", publicId: "inspection", expectedRevision: 1 });
  await expect(apply({ kind: "task.update", publicId: "inspection", expectedRevision: 2, patch: { repeat: null } }))
    .rejects.toThrow(/INVALID_STATE/);
  expect(await read("inspection")).toMatchObject({ repeat: "weekly", status: "archived", revision: 2 });
});

test("a removed project prevents propagation and leaves the original task open", async () => {
  const { t, workspaceId, apply, read, tasks } = await fixture();
  const projectId = await t.run(({ db }) => insertProject(db, workspaceId, "finance"));
  await apply({ kind: "task.create", publicId: "reports", title: "Reports", projectId,
    plannedDate: "2027-01-02", repeat: "weekly" });
  await t.run(({ db }) => db.delete("projects", projectId));
  await expect(apply({ kind: "task.update", publicId: "reports", expectedRevision: 1, patch: { status: "done" } }))
    .rejects.toThrow(/NOT_FOUND/);
  expect(await read("reports")).toMatchObject({ status: "inbox", revision: 1 });
  expect(await tasks()).toHaveLength(1);
});
