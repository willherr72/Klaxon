import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import type { GenericId } from "convex/values";
import { expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { encodeBackup, type BackupPayload } from "../convex/model/backupFormat";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

// Match the workspace endpoint fixture. The provider tests cover session
// verification; these calls exercise the registered backup authorization.
vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const exportWorkspace = makeFunctionReference<"query", { workspaceId: GenericId<"workspaces"> }, { archive: string }>("backups:exportWorkspace");
const restoreWorkspace = makeFunctionReference<"mutation", { archive: string; operationId: string }, {
  workspaceId: GenericId<"workspaces">; workspacePublicId: string;
}>("backups:restoreWorkspace");

function restoreArgs(archive: string, operationId = crypto.randomUUID()) {
  return { archive, operationId };
}

test("restoring a manual pull request builds its repository lookup without restoring an integration", async () => {
  const { owner, workspaceId, backend, taskId } = await setup();
  const canonicalUrl = "https://github.com/Fixture-Org/Planner/pull/71/files";
  await backend.run(({ db }) => db.insert("externalLinks", { workspaceId, taskId, publicId: "pull-request",
    provider: "url", relationship: "reference", canonicalUrl, ...recordVersion }));
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  await backend.run(async ({ db }) => {
    const link = await db.query("externalLinks").withIndex("by_workspace_github_pr_removed", q =>
      q.eq("workspaceId", restored.workspaceId).eq("githubPrKey", "fixture-org/planner#71").eq("removedAt", undefined)).unique();
    expect(link).toMatchObject({ publicId: "pull-request", canonicalUrl });
    expect(link?.connectionId).toBeUndefined();
    expect(link?.githubRefreshJob).toBeUndefined();
    expect(link?.githubPullRequest).toBeUndefined();
  });
  expect((await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).archive).toEqual(archive);
});

async function setup() {
  const backend = convexTest({ schema, modules: {
    "../convex/_generated/inline-only.ts": async () => ({}),
    "../convex/backups.ts": () => import("../convex/backups"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/captures.ts": () => import("../convex/captures"),
    "../convex/connections.ts": () => import("../convex/connections"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/organization.ts": () => import("../convex/organization"),
    "../convex/projects.ts": () => import("../convex/projects"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
  } });
  const { ownerId, foreignId, workspaceId, taskId, connectionId } = await backend.run(async ({ db }) => {
    const ownerId = await db.insert("users", {});
    const foreignId = await db.insert("users", {});
    const workspaceId = await db.insert("workspaces", { ownerId, name: "Example", publicId: "source", ...recordVersion });
    await db.insert("memberships", { workspaceId, userId: ownerId, role: "owner", publicId: "owner", ...recordVersion });
    await db.patch(ownerId, { personalWorkspaceId: workspaceId });
    const projectId = await db.insert("projects", { workspaceId, publicId: "project", name: "Example", area: " WORK ", rank: 0, ...recordVersion });
    const laneId = await db.insert("lanes", { workspaceId, publicId: "lane", name: "Default", projectId,
      rank: 0, isDefault: true, ...recordVersion });
    await db.patch(projectId, { board: { laneIds: [laneId] } });
    const captureId = await db.insert("captures", { workspaceId, publicId: "capture", body: "Thought ☕", tags: [], ...recordVersion });
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "task", { laneId, projectId,
      status: "archived", archivedFromStatus: "waiting", archivedAt: 7,
      source: { kind: "capture", captureId }, plannedDate: "2026-11-25", rank: 0.5 }));
    await db.patch(captureId, { promotedTaskId: taskId });
    await db.insert("taskSteps", { workspaceId, publicId: "step", taskId, title: "A step", rank: 0.25,
      completed: true, completedAt: 2, ...recordVersion });
    await db.insert("dayNotes", { workspaceId, publicId: "note", localDate: "2026-11-25", body: "", ...recordVersion });
    const planId = await db.insert("dayPlans", { workspaceId, publicId: "plan", localDate: "2026-11-25",
      timezone: "America/Chicago", source: "manual", focusTaskIds: [taskId], ...recordVersion });
    await db.insert("timeBlocks", { workspaceId, publicId: "block", localDate: "2026-11-25",
      timezone: "America/Chicago", startAt: 3, endAt: 4, locked: true, origin: "manual", taskId, planId, ...recordVersion });
    const reminderId = await db.insert("reminders", { workspaceId, publicId: "reminder", taskId, title: "Reminder",
      priority: "high", dueAt: 5, nextTriggerAt: 6, snoozeUntil: 6, timezone: "UTC", state: "snoozed",
      recurrence: { kind: "weekly", weekdays: [0, 6] }, ...recordVersion });
    await db.insert("reminderOccurrences", { workspaceId, reminderId, publicId: "occurrence", reminderRevision: 1,
      occurrenceKey: "private-occurrence", dueAt: 5, timezone: "UTC", state: "snoozed", deliveryState: "scheduled", ...recordVersion });
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId,
      publicId: "connection", provider: "linear", accountId: "private-account", scopeIds: ["private-team"],
      requestedScopes: ["read"], grantedScopes: ["read"],
      state: "active", ...recordVersion });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "fixture", sealed: "private-connection-secret" });
    await db.patch(connectionId, { secretRef });
    await db.insert("externalLinks", { workspaceId, publicId: "link", taskId, connectionId, provider: "linear",
      externalObjectId: "LINEAR-1", canonicalUrl: "https://linear.example/issue/LINEAR-1", label: "Managed issue",
      relationship: "managed_mirror", cached: { title: "private-cache" }, refreshedAt: 4, ...recordVersion });
    await db.insert("dayNotes", { workspaceId, publicId: "linked-note", localDate: "2026-11-26", body: "Attribution",
      source: { kind: "integration", connectionId }, ...recordVersion });
    await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "preferences", timezone: "UTC",
      workHours: [{ weekday: 0, startMinute: 480, endMinute: 960 }],
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      notificationSettings: { enabled: true, webPush: true, native: false },
      importFilters: [{ provider: "linear", connectionId, scopeIds: ["private-scope"] },
        { provider: "github", assignedOnly: true }], ...recordVersion });
    return { ownerId, foreignId, workspaceId, taskId, connectionId };
  });
  const owner = backend.withIdentity({ subject: ownerId });
  async function rankedInbox(id: GenericId<"workspaces">) {
    const { page } = await owner.query(api.tasks.list, { workspaceId: id,
      filter: { kind: "rankedStatus", status: "inbox" }, paginationOpts: { numItems: 10, cursor: null } });
    return page.map(({ publicId, rank, rankTieBreak, createdAt }) => ({ publicId, rank, rankTieBreak, createdAt }));
  }
  return { backend, workspaceId, ownerId, foreignId, taskId, connectionId,
    owner, rankedInbox,
    foreign: backend.withIdentity({ subject: foreignId }) };
}

test("portable restore keeps the Backlog completion day separate from the planned date", async () => {
  const { backend, owner, workspaceId } = await setup();
  await backend.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "finished", {
    status: "done", completedAt: Date.parse("2027-02-25T05:30Z"), backlogCompletedOn: "2027-02-24", plannedDate: "2027-02-26",
  })));
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  expect(JSON.parse(archive).payload.tasks).toContainEqual(expect.objectContaining({
    publicId: "finished", backlogCompletedOn: "2027-02-24", plannedDate: "2027-02-26",
  }));
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect(await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).toEqual({ archive });
  const invalid = JSON.parse(archive);
  const task = invalid.payload.tasks.find((row: { publicId: string }) => row.publicId === "finished");
  task.backlogCompletedOn = "2027-02-30";
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(invalid)))).rejects.toThrow(/BACKUP_INVALID/);
  task.backlogCompletedOn = "2027-02-24";
  task.status = "inbox";
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(invalid)))).rejects.toThrow(/BACKUP_INVALID/);
});

test("portable restore preserves the ranked Inbox when public IDs and saved timestamps differ from creation order", async () => {
  const { backend, owner, workspaceId, rankedInbox } = await setup();
  await backend.run(async ({ db }) => {
    for (const [publicId, createdAt, rankTieBreak] of [
      ["z-native", 4, undefined], ["explicit-later", 3, 10],
      ["a-native", 2, undefined], ["explicit-earlier", 1, 5],
    ] as const) {
      await db.insert("tasks", taskRecord(workspaceId, publicId, { status: "inbox", rank: 0.5, createdAt, rankTieBreak }));
    }
  });
  const original = await rankedInbox(workspaceId);
  expect(original.map(task => task.publicId)).toEqual(["z-native", "a-native", "explicit-earlier", "explicit-later"]);
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect(await rankedInbox(restored.workspaceId)).toEqual(original);
  expect(await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).toEqual({ archive });
});

test("version 1 archives retain the task order they recorded for rank ties", async () => {
  const { owner, workspaceId, rankedInbox } = await setup();
  const envelope = JSON.parse((await owner.query(exportWorkspace, { workspaceId })).archive);
  const archived = envelope.payload.tasks[0];
  const inbox = { status: "inbox", priority: "normal", rank: 1, ...recordVersion };
  envelope.payload.tasks = [
    { ...inbox, publicId: "a", title: "Created later", createdAt: 2 },
    { ...inbox, publicId: "b", title: "Created earlier", createdAt: 1 },
    archived,
  ];
  const archive = await rechecksum(envelope);
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect((await rankedInbox(restored.workspaceId)).map(task => task.publicId)).toEqual(["a", "b"]);
  const copy = await owner.query(exportWorkspace, { workspaceId: restored.workspaceId });
  expect(JSON.parse(copy.archive)).toEqual(JSON.parse(archive));
});

test("archive task order breaks ties in status and deadline lists after restore", async () => {
  const { backend, owner, workspaceId } = await setup();
  await backend.run(async ({ db }) => {
    for (const [rank, publicId] of ["first", "second", "third"].entries()) {
      await db.insert("tasks", taskRecord(workspaceId, publicId, { rank, rankTieBreak: rank,
        status: rank === 1 ? "done" : "ready",
        ...(rank > 0 ? { deadline: { kind: "instant" as const, at: 90 } } : {}) }));
    }
  });
  async function lists(id: GenericId<"workspaces">) {
    const args = { workspaceId: id, paginationOpts: { numItems: 10, cursor: null } };
    const status = await owner.query(api.tasks.list, { ...args, filter: { kind: "status", status: "ready" } });
    const deadline = await owner.query(api.tasks.list, { ...args, filter: { kind: "deadlineInstant", from: 90, until: 91 } });
    return [status, deadline].map(result => result.page.map(task => task.publicId));
  }
  expect(await lists(workspaceId)).toEqual([["first", "third"], ["second", "third"]]);
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const { payload } = JSON.parse(archive) as { payload: BackupPayload };
  payload.tasks.reverse();
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(await encodeBackup(payload)));
  expect(await lists(restored.workspaceId)).toEqual([["third", "first"], ["third", "second"]]);
});

test("portable restore preserves list, board and search results when index keys tie", async () => {
  const { backend, owner, workspaceId, taskId } = await setup();
  await backend.run(async ({ db }) => {
    await db.insert("projects", { workspaceId, publicId: "a-project", name: "Second", rank: 0, ...recordVersion });
    for (const publicId of ["z-capture", "a-capture"]) {
      await db.insert("captures", { workspaceId, publicId, body: "Idea", tags: [], ...recordVersion });
    }
    await db.insert("reminders", { workspaceId, publicId: "a-reminder", taskId, title: "Later", priority: "normal",
      dueAt: 5, state: "completed", timezone: "UTC", ...recordVersion });
    await db.insert("externalLinks", { workspaceId, publicId: "a-link", taskId, relationship: "reference",
      provider: "url", canonicalUrl: "https://example.com", ...recordVersion });
    for (const [publicId, localDate] of [["z-note", "2026-11-27"], ["a-note", "2026-11-28"]]) {
      await db.insert("dayNotes", { workspaceId, publicId, localDate, body: "Katabatic", ...recordVersion });
    }
    // The board reads the first 65 active lanes per group before it sorts and returns 64.
    for (let i = 66; i > 0; i--) {
      const publicId = "shared-" + String(i).padStart(2, "0");
      await db.insert("lanes", { workspaceId, publicId, name: publicId, rank: 1, isDefault: false, ...recordVersion });
    }
  });
  async function readLists(workspaceId: GenericId<"workspaces">) {
    const args = { workspaceId, paginationOpts: { numItems: 10, cursor: null } };
    const ids = (rows: readonly { publicId: string }[]) => rows.map(row => row.publicId);
    const task = await owner.query(api.tasks.get, { workspaceId, publicId: "task" });
    if (!task?.projectId) throw new Error("Missing project task");
    return {
      projects: ids((await owner.query(api.projects.list, args)).page),
      captures: ids((await owner.query(api.captures.list, args)).page),
      reminders: ids((await owner.query(api.reminders.list, args)).page),
      externalLinks: ids((await owner.query(api.links.list, { ...args, taskId: task._id })).page),
      dayNotes: ids((await owner.query(api.organization.search, { workspaceId, text: "Katabatic" })).notes),
      lanes: ids((await owner.query(api.organization.lanes, { workspaceId, projectId: task.projectId })).lanes),
    };
  }
  const before = await readLists(workspaceId);
  expect(before).toMatchObject({ projects: ["project", "a-project"], captures: ["a-capture", "z-capture"],
    reminders: ["reminder", "a-reminder"], externalLinks: ["link", "a-link"] });
  expect([...before.dayNotes].sort()).toEqual(["a-note", "z-note"]);
  expect(before.lanes.slice(0, 2)).toEqual(["lane", "shared-02"]);
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect(await readLists(restored.workspaceId)).toEqual(before);
  expect(await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).toEqual({ archive });
});

test("round-trips portable planning records and remaps all relationships into an isolated workspace", async () => {
  const { backend, owner, workspaceId, ownerId, taskId } = await setup();
  const timeline = { start: "2026-11-24", end: "due", milestone: true, dependsOn: ["outside"] };
  await backend.run(({ db }) => db.patch(taskId, { timeline }));
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  expect(archive).toContain('"archivedFromStatus":"waiting"');
  expect(archive).not.toContain(workspaceId);
  expect(archive).not.toContain(ownerId);
  expect(archive).not.toContain("private-occurrence");
  expect(archive).not.toContain("private-");
  expect(archive).not.toContain("connectionId");
  expect(JSON.parse(archive).payload).toMatchObject({
    workspaceName: "Example",
    projects: [{ publicId: "project", board: { laneIds: ["lane"] } }],
    lanes: [{ publicId: "lane", projectId: "project", isDefault: true }],
    tasks: [{ publicId: "task", projectId: "project", laneId: "lane", timeline, rank: 0.5, plannedDate: "2026-11-25" }],
    taskSteps: [{ publicId: "step", taskId: "task", completedAt: 2, rank: 0.25 }],
    captures: [{ publicId: "capture", body: "Thought ☕", promotedTaskId: "task" }],
    dayNotes: [{ publicId: "note", localDate: "2026-11-25", body: "" }, { publicId: "linked-note" }],
    dayPlans: [{ publicId: "plan", focusTaskIds: ["task"] }],
    timeBlocks: [{ publicId: "block", taskId: "task", planId: "plan", locked: true }],
    reminders: [{ publicId: "reminder", taskId: "task", state: "snoozed", snoozeUntil: 6, nextTriggerAt: 6,
      recurrence: { kind: "weekly", weekdays: [0, 6] } }],
    externalLinks: [{ publicId: "link", taskId: "task", relationship: "reference" }],
    preferences: [{ publicId: "preferences", timezone: "UTC", notificationSettings: { enabled: true } }],
  });
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect(restored.workspaceId).not.toBe(workspaceId);
  const reexported = await owner.query(exportWorkspace, { workspaceId: restored.workspaceId });
  expect(reexported.archive).toBe(archive);
  await backend.run(async ({ db }) => {
    const dest = restored.workspaceId;
    const sourceTask = await db.query("tasks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId)).unique();
    const task = (await db.query("tasks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", dest)).unique())!;
    expect(task._id).not.toBe(sourceTask?._id);
    expect(task.source?.kind).toBe("capture");
    if (task.source?.kind !== "capture") throw new Error("Missing capture attribution");
    expect(await db.get(task.source.captureId)).toMatchObject({ workspaceId: dest, promotedTaskId: task._id });
    expect(await db.get(task.projectId!)).toMatchObject({ workspaceId: dest, area: " WORK ", areaBucket: "work",
      board: { laneIds: [task.laneId] } });
    expect(await db.get(task.laneId!)).toMatchObject({ workspaceId: dest, projectId: task.projectId });
    expect(await db.query("taskSteps").withIndex("by_workspace_task_rank", q => q.eq("workspaceId", dest)).unique())
      .toMatchObject({ taskId: task._id, rank: 0.25, completed: true });
    expect(await db.query("reminderOccurrences").withIndex("by_workspace_due_at", q => q.eq("workspaceId", dest)).collect()).toEqual([]);
    expect(await db.query("externalLinks").withIndex("by_workspace_task", q => q.eq("workspaceId", dest)).unique())
      .toMatchObject({ taskId: task._id, relationship: "reference", externalObjectId: "LINEAR-1" });
    expect(await db.query("integrationConnections").withIndex("by_workspace_public_id", q => q.eq("workspaceId", dest)).collect()).toEqual([]);
    expect(await db.query("preferences").withIndex("by_workspace_user", q => q.eq("workspaceId", dest)).unique())
      .toMatchObject({ userId: ownerId, importFilters: [{ provider: "github", assignedOnly: true }] });
    expect(await db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", dest)).collect())
      .toMatchObject([{ userId: ownerId, role: "owner" }]);
  });
});

test.each(["connected", "paused", "reauthorization_required", "disconnected before purge", "successor owner",
  "missing read grant", "missing envelope", "other connection envelope"] as const)(
  "exports and restores only visible Linear reference fields (%s)", async state => {
    const { backend, workspaceId, taskId, connectionId, owner, foreign, foreignId } = await setup();
    await backend.run(({ db }) => db.patch(taskId, { title: "Review the calibration", source: { kind: "integration", connectionId } }));
    const manualTaskId = await backend.run(({ db }) => db.insert("tasks", taskRecord(workspaceId, "manual-task")));
    const manual = { canonicalUrl: "https://linear.example/issue/MANUAL-2", label: "My reference" };
    await owner.mutation(api.links.apply, { workspaceId, taskId: manualTaskId, operationId: crypto.randomUUID(),
      command: { kind: "link.add", publicId: "manual", url: manual.canonicalUrl, label: manual.label } });

    if (state === "disconnected before purge") {
      await owner.mutation(api.connections.disconnect, { workspaceId, publicId: "connection",
        operationId: crypto.randomUUID(), expectedRevision: 1 });
    } else if (state === "successor owner") {
      await backend.run(async ({ db }) => {
        const membership = (await db.query("memberships").unique())!;
        await db.patch(membership._id, { role: "planner" });
        await db.patch(workspaceId, { ownerId: foreignId });
        await db.insert("memberships", { workspaceId, userId: foreignId, role: "owner", publicId: "next", ...recordVersion });
      });
    } else if (state === "missing read grant") {
      await backend.run(({ db }) => db.patch(connectionId, { grantedScopes: [] }));
    } else if (state === "paused" || state === "reauthorization_required") {
      await backend.run(({ db }) => db.patch(connectionId, { state }));
    } else if (state === "missing envelope" || state === "other connection envelope") {
      await backend.run(async ({ db }) => {
        const envelope = (await db.query("integrationSecrets").unique())!;
        if (state === "missing envelope") await db.delete(envelope._id);
        else {
          const source = (await db.get(connectionId))!;
          const other = await db.insert("integrationConnections", { workspaceId, userId: source.userId, provider: "linear",
            accountId: "other-account", publicId: "other-connection", scopeIds: ["other-team"], state: "active", ...recordVersion });
          const otherRef = await db.insert("integrationSecrets", { connectionId: other, revision: 1, iv: "fixture", sealed: "other" });
          await db.patch(connectionId, { secretRef: otherRef });
        }
      });
    }

    const exporter = state === "successor owner" ? foreign : owner;
    const readable = state === "connected" || state === "paused" || state === "reauthorization_required";
    const managed = { externalObjectId: "LINEAR-1", canonicalUrl: "https://linear.example/issue/LINEAR-1", label: "Managed issue" };
    const visible = await exporter.query(api.links.list, { workspaceId, taskId, paginationOpts: { numItems: 10, cursor: null } });
    expect(visible.page).toMatchObject([{ publicId: "link", relationship: "managed_mirror" }]);
    if (readable) expect(visible.page[0]).toMatchObject(managed);
    else for (const key of Object.keys(managed)) expect(visible.page[0]).not.toHaveProperty(key);
    const matches = await exporter.query(api.organization.search, { workspaceId, text: managed.externalObjectId });
    expect(matches.tasks.map(task => task.publicId)).toEqual(readable ? ["task"] : []);

    const { archive } = await exporter.query(exportWorkspace, { workspaceId });
    const restored = await exporter.mutation(restoreWorkspace, restoreArgs(archive));
    const copy = await exporter.query(exportWorkspace, { workspaceId: restored.workspaceId });
    for (const json of [archive, copy.archive]) {
      const { tasks, externalLinks } = JSON.parse(json).payload;
      expect(tasks).toContainEqual(expect.objectContaining({ publicId: "task", title: "Review the calibration" }));
      const [mirror, reference] = externalLinks;
      expect(mirror).toEqual({ publicId: "link", taskId: "task", provider: "linear", relationship: "reference",
        ...recordVersion, ...(readable ? managed : {}) });
      expect(reference).toMatchObject({ publicId: "manual", provider: "url", relationship: "reference", ...manual });
      if (!readable) for (const value of Object.values(managed)) expect(json).not.toContain(value);
    }
  });

test("requires an owner to export and an authenticated user to restore", async () => {
  const { backend, owner, foreign, workspaceId, foreignId } = await setup();
  await expect(backend.query(exportWorkspace, { workspaceId })).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(foreign.query(exportWorkspace, { workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await backend.run(({ db }) => db.insert("memberships", { workspaceId, userId: foreignId, role: "planner",
    publicId: "planner", ...recordVersion }));
  await expect(foreign.query(exportWorkspace, { workspaceId })).rejects.toThrow(/FORBIDDEN/);
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  await expect(backend.mutation(restoreWorkspace, restoreArgs(archive))).rejects.toThrow(/UNAUTHENTICATED/);
  const restored = await foreign.mutation(restoreWorkspace, restoreArgs(archive));
  await expect(owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  expect(await foreign.query(exportWorkspace, { workspaceId: restored.workspaceId })).toEqual({ archive });
});

test("rejects malformed, stale, tampered and oversized archives without publishing a workspace", async () => {
  const { backend, owner, workspaceId } = await setup();
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const parsed = JSON.parse(archive);
  await expect(owner.mutation(restoreWorkspace, restoreArgs("{"))).rejects.toThrow(/BACKUP_INVALID/);
  await expect(owner.mutation(restoreWorkspace, restoreArgs(JSON.stringify({ ...parsed, version: 0 }))))
    .rejects.toThrow(/BACKUP_VERSION/);
  await expect(owner.mutation(restoreWorkspace, restoreArgs(archive.replace("Thought", "Forged"))))
    .rejects.toThrow(/BACKUP_CHECKSUM/);
  await expect(owner.mutation(restoreWorkspace, restoreArgs(" ".repeat(1_310_721)))).rejects.toThrow(/BACKUP_LIMIT/);
  await expect(owner.mutation(restoreWorkspace, restoreArgs("☕".repeat(436_907)))).rejects.toThrow(/BACKUP_LIMIT/);
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(1);
});

test("exports and restores exactly 1.25 MiB of UTF-8 and refuses an additional byte", async () => {
  const { owner, backend, workspaceId } = await setup();
  const exportCurrent = () => owner.query(exportWorkspace, { workspaceId });
  const { archive: original } = await exportCurrent();
  const padding = 1280 * 1024 - new TextEncoder().encode(original).byteLength;
  const capture = await backend.run(({ db }) => db.query("captures").withIndex("by_workspace_public_id",
    q => q.eq("workspaceId", workspaceId).eq("publicId", "capture")).unique());
  if (!capture) throw new Error("Missing fixture capture");
  const half = Math.floor(padding / 2);
  const body = capture.body + "x".repeat(half);
  await backend.run(async ({ db }) => {
    const note = await db.query("dayNotes").withIndex("by_workspace_public_id",
      q => q.eq("workspaceId", workspaceId).eq("publicId", "note")).unique();
    if (!note) throw new Error("Missing fixture day note");
    await db.patch(note._id, { body: note.body + "x".repeat(padding - half) });
    await db.patch(capture._id, { body });
  });
  const { archive } = await exportCurrent();
  expect(new TextEncoder().encode(archive).byteLength).toBe(1_310_720);
  const copy = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect((await owner.query(exportWorkspace, { workspaceId: copy.workspaceId })).archive).toBe(archive);
  await backend.run(({ db }) => db.patch(capture._id, { body: body + "x" }));
  await expect(exportCurrent()).rejects.toThrow(/BACKUP_LIMIT/);
});

async function rechecksum(archive: ReturnType<typeof JSON.parse>) {
  const canonical = JSON.stringify(archive.payload, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  archive.checksum = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return JSON.stringify(archive, null, 2);
}

test.each(["dayPlans", "dayNotes"] as const)("preserves conflicting %s in export and refuses to restore an ambiguous date", async table => {
  const { backend, owner, workspaceId } = await setup();
  const original = await owner.query(exportWorkspace, { workspaceId });
  const localDate = "2026-11-25";
  await backend.run(async ({ db }) => {
    if (table === "dayNotes") {
      await db.insert(table, { workspaceId, publicId: "second-note", localDate, body: "Keep both notes", ...recordVersion });
    } else {
      await db.insert(table, { workspaceId, publicId: "second-plan", localDate, timezone: "UTC",
        source: "manual", focusTaskIds: [], ...recordVersion });
    }
  });
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const { payload } = JSON.parse(archive) as { payload: BackupPayload };
  expect(payload[table].filter(row => row.localDate === localDate)).toHaveLength(2);
  const operationId = crypto.randomUUID();
  await expect(owner.mutation(restoreWorkspace, restoreArgs(archive, operationId)))
    .rejects.toMatchObject({ data: { code: "BACKUP_DATE_CONFLICT", collection: table, localDate } });
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(1);
  expect(await backend.run(({ db }) => db.query("operationReceipts").collect())).toHaveLength(0);
  expect(await owner.query(exportWorkspace, { workspaceId })).toEqual({ archive });
  const retry = restoreArgs(original.archive, operationId);
  const copy = await owner.mutation(restoreWorkspace, retry);
  expect(await owner.mutation(restoreWorkspace, retry)).toEqual(copy);
  expect(await owner.query(exportWorkspace, { workspaceId: copy.workspaceId })).toEqual(original);
});

test("restoring portable timestamps uses the planner's UTC date range and preserves the source archive", async () => {
  const { backend, owner, taskId, workspaceId } = await setup();
  const limit = 8_640_000_000_000_000;
  const operationId = crypto.randomUUID();
  await backend.run(({ db }) => db.patch("tasks", taskId, { deadline: { kind: "instant", at: limit + 1 } }));
  const historical = await owner.query(exportWorkspace, { workspaceId });
  const envelope = JSON.parse(historical.archive);
  expect(envelope.payload.tasks[0].deadline.at).toBe(limit + 1);
  await expect(owner.mutation(restoreWorkspace, restoreArgs(historical.archive, operationId)))
    .rejects.toMatchObject({ data: { code: "BACKUP_TIME_RANGE", collection: "tasks", field: "deadline.at" } });

  envelope.payload.tasks[0].deadline.at = limit;
  envelope.payload.reminders[0].snoozeUntil = -limit - 1;
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(envelope), operationId)))
    .rejects.toMatchObject({ data: { code: "BACKUP_TIME_RANGE", collection: "reminders", field: "snoozeUntil" } });
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(1);
  expect(await backend.run(({ db }) => db.query("operationReceipts").collect())).toHaveLength(0);
  expect(await owner.query(exportWorkspace, { workspaceId })).toEqual(historical);

  envelope.payload.reminders[0].dueAt = -limit;
  envelope.payload.reminders[0].snoozeUntil = 6;
  const valid = restoreArgs(await rechecksum(envelope), operationId);
  const copy = await owner.mutation(restoreWorkspace, valid);
  expect(await owner.mutation(restoreWorkspace, valid)).toEqual(copy);
  const restored = JSON.parse((await owner.query(exportWorkspace, { workspaceId: copy.workspaceId })).archive);
  expect(restored.payload.tasks[0].deadline.at).toBe(limit);
  expect(restored.payload.reminders[0].dueAt).toBe(-limit);
});

test("rejects correctly checksummed payloads with stale, foreign or malformed relationships", async () => {
  const { owner, backend, workspaceId, foreignId } = await setup();
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const otherTask = await backend.run(async ({ db }) => {
    const otherWorkspace = await db.insert("workspaces", { ownerId: foreignId,
      name: "Other", publicId: "other", ...recordVersion });
    return db.insert("tasks", taskRecord(otherWorkspace, "foreign-task"));
  });
  for (const invalidId of ["deleted-task", "foreign-task", otherTask]) {
    const envelope = JSON.parse(archive);
    envelope.payload.externalLinks[0].taskId = invalidId;
    await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(envelope))))
      .rejects.toThrow(/BACKUP_RELATIONSHIP/);
  }
  const malformed = JSON.parse(archive);
  malformed.payload.tasks[0].deadline = { kind: "date", date: "2026-02-30" };
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(malformed)))).rejects.toThrow(/BACKUP_INVALID/);
  const brokenTimeline = JSON.parse(archive);
  brokenTimeline.payload.tasks[0].timeline = { milestone: false, dependsOn: ["task"] };
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(brokenTimeline)))).rejects.toThrow(/BACKUP_INVALID/);
  const ambiguous = JSON.parse(archive);
  ambiguous.payload.tasks.push(ambiguous.payload.tasks[0]);
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(ambiguous)))).rejects.toThrow(/BACKUP_RELATIONSHIP/);
  const wrongProject = JSON.parse(archive);
  const project = wrongProject.payload.projects[0];
  wrongProject.payload.projects.push({ ...project, publicId: "other-project", board: { laneIds: [] } });
  wrongProject.payload.tasks[0].projectId = "other-project";
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(wrongProject))))
    .rejects.toThrow(/BACKUP_RELATIONSHIP/);
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(2);

  await backend.run(async ({ db }) => {
    const link = (await db.query("externalLinks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId)).unique())!;
    await db.patch(link._id, { taskId: otherTask });
  });
  await expect(owner.query(exportWorkspace, { workspaceId })).rejects.toThrow(/BACKUP_RELATIONSHIP/);
  await backend.run(({ db }) => db.delete(otherTask));
  await expect(owner.query(exportWorkspace, { workspaceId })).rejects.toThrow(/BACKUP_RELATIONSHIP/);
});

test("bounds record count in both directions without silently truncating", async () => {
  const { owner, backend, workspaceId } = await setup();
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const envelope = JSON.parse(archive);
  const task = envelope.payload.tasks[0];
  task.tags = Array(501).fill("tag");
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(envelope)))).rejects.toThrow(/BACKUP_INVALID/);
  delete task.tags;
  envelope.payload.tasks = Array.from({ length: 2000 }, (_, i) => ({ ...task, publicId: `task-${i}` }));
  await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(envelope)))).rejects.toThrow(/BACKUP_LIMIT/);
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(1);

  await backend.run(async ({ db }) => {
    for (let i = 0; i < 2000; i++) await db.insert("tasks", taskRecord(workspaceId, `extra-${i}`));
  });
  await expect(owner.query(exportWorkspace, { workspaceId })).rejects.toThrow(/BACKUP_LIMIT/);
});

test("repeating task chains restore once and invalid chains are rejected before allocating a workspace", async () => {
  const { owner, workspaceId, backend } = await setup();
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const encoded: { payload: BackupPayload } = JSON.parse(archive);
  const original = encoded.payload.tasks[0];
  original.repeat = "weekly";
  original.repeatSuccessorPublicId = "task-next";
  const next: BackupPayload["tasks"][number] = { ...original, publicId: "task-next", status: "ready", plannedDate: "2026-12-02" };
  delete next.repeatSuccessorPublicId;
  delete next.archivedFromStatus;
  delete next.archivedAt;
  encoded.payload.tasks.push(next);

  const assertInvalid = async (change: (tasks: BackupPayload["tasks"]) => void, error: RegExp) => {
    const edited = structuredClone(encoded);
    change(edited.payload.tasks);
    await expect(owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(edited)))).rejects.toThrow(error);
  };
  await assertInvalid(rows => { rows[0].repeatSuccessorPublicId = "absent"; }, /BACKUP_RELATIONSHIP/);
  await assertInvalid(rows => { rows[1].repeatSuccessorPublicId = rows[0].publicId; }, /BACKUP_RELATIONSHIP/);
  await assertInvalid(rows => { rows.push({ ...rows[0], publicId: "another-parent" }); }, /BACKUP_RELATIONSHIP/);
  await assertInvalid(rows => { delete rows[0].repeat; }, /BACKUP_RELATIONSHIP/);
  await assertInvalid(rows => { delete rows[1].plannedDate; }, /BACKUP_INVALID/);
  await assertInvalid(rows => { rows[1].plannedDate = "0000-01-01"; }, /BACKUP_INVALID/);
  expect(await backend.run(({ db }) => db.query("workspaces").collect())).toHaveLength(1);

  const restored = await owner.mutation(restoreWorkspace, restoreArgs(await rechecksum(encoded)));
  const copy = JSON.parse((await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).archive);
  expect(copy.payload.tasks).toEqual(encoded.payload.tasks);
  expect(copy.payload.reminders).toEqual(encoded.payload.reminders);
});

test("restore replays safely after rejection, concurrent retries and a lost response", async () => {
  const { owner, backend, workspaceId, foreign } = await setup();
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const args = restoreArgs(archive);
  await expect(owner.mutation(restoreWorkspace, { ...args, operationId: "not-a-uuid" })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(owner.mutation(restoreWorkspace, { ...args, archive: archive.replace("Thought", "Forged") }))
    .rejects.toThrow(/BACKUP_CHECKSUM/);
  expect(await backend.run(({ db }) => db.query("operationReceipts").collect())).toEqual([]);

  const [, retry] = await Promise.all([
    owner.mutation(restoreWorkspace, args),
    owner.mutation(restoreWorkspace, args),
  ]);
  await owner.mutation(api.workspaces.setStartupPreference, {
    workspaceId: retry.workspaceId, expectedRevision: 0, operationId: crypto.randomUUID(),
  });
  const reformatted = JSON.stringify(JSON.parse(archive), null, 2);
  expect(await owner.mutation(restoreWorkspace, { ...args, archive: reformatted })).toEqual(retry);

  const changed = JSON.parse(archive);
  changed.payload.workspaceName = "Changed";
  await expect(owner.mutation(restoreWorkspace, { ...args, archive: await rechecksum(changed) }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await backend.run(async ({ db }) => {
    expect(await db.query("workspaces").collect()).toHaveLength(2);
    const receipt = await db.query("operationReceipts").unique();
    expect(receipt).toMatchObject({ workspaceId, operationId: args.operationId, result: {
      target: { kind: "workspace", id: retry.workspaceId }, targetPublicId: retry.workspacePublicId,
    } });
  });

  expect((await owner.mutation(restoreWorkspace, restoreArgs(archive))).workspaceId).not.toBe(retry.workspaceId);
  expect((await foreign.mutation(restoreWorkspace, args)).workspaceId).not.toBe(retry.workspaceId);
});

test("portable restore keeps workstream definitions and each task's choice", async () => {
  const { backend, owner, workspaceId, taskId } = await setup();
  await backend.run(async ({ db }) => {
    const task = await db.get(taskId);
    await db.patch(task!.projectId!, { workstreams: ["Mechanical", "Firmware"] });
    await db.patch(taskId, { workstream: "Mechanical" });
  });
  const { archive } = await owner.query(exportWorkspace, { workspaceId });
  const restored = await owner.mutation(restoreWorkspace, restoreArgs(archive));
  expect(await owner.query(api.tasks.get, { workspaceId: restored.workspaceId, publicId: "task", includeProjectWorkstreams: true }))
    .toMatchObject({ workstream: "Mechanical", projectWorkstreams: ["Mechanical", "Firmware"] });
  expect((await owner.query(exportWorkspace, { workspaceId: restored.workspaceId })).archive).toEqual(archive);
});
