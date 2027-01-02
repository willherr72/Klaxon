import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { applyTaskDomainCommand } from "../convex/model/taskDomain";
import { insertProject, insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const url = "https://app.t3.codes/threads/local/design";
const runKey = "a".repeat(64);
async function fixture() {
  const t = convexTest({
    schema,
    modules: {
      "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
      "../convex/dispatch.ts": () => import("../convex/dispatch"),
      "../convex/captainReplies.ts": () => import("../convex/captainReplies"),
      "../convex/links.ts": () => import("../convex/links"),
      "../convex/agenda.ts": () => import("../convex/agenda"),
    },
  });
  const { workspaceId, ownerId, editorId, projectId, first, second, step } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "work");
    const ownerId = (await db.get(workspaceId))!.ownerId;
    const editorId = await db.insert("users", {});
    for (const [userId, role] of [
      [ownerId, "owner"],
      [editorId, "planner"],
    ] as const)
      await db.insert("memberships", { workspaceId, userId, role, publicId: role, ...recordVersion });
    const projectId = await insertProject(db, workspaceId, "Controller");
    const other = await insertProject(db, workspaceId, "Other");
    const fields = { projectId, description: "Review schematic", tags: ["T3"] };
    const first = await db.insert("tasks", taskRecord(workspaceId, "FW", fields));
    const second = await db.insert("tasks", taskRecord(workspaceId, "HW", { ...fields, priority: "urgent" }));
    for (const [id, patch] of Object.entries({
      noTag: { tags: [] },
      unrelated: { projectId: other },
      deferred: { plannedDate: "2099-12-30" },
      blocked: { tags: ["t3", "depends-on:missing"] },
      waiting: { status: "waiting" as const },
      noDescription: { description: "" },
      inProgress: { status: "in_progress" as const },
    })) {
      const taskId = await db.insert("tasks", taskRecord(workspaceId, id, { ...fields, priority: "urgent", ...patch }));
      await db.insert("taskSteps", {
        ...recordVersion,
        workspaceId,
        publicId: id + "-check",
        taskId,
        completed: false,
        title: "Run tests",
        rank: 0,
      });
    }
    const step = await db.insert("taskSteps", {
      ...recordVersion,
      workspaceId,
      publicId: "pins",
      taskId: second,
      completed: false,
      title: "Verify pins",
      rank: 0,
    });
    await db.insert("taskSteps", {
      ...recordVersion,
      workspaceId,
      publicId: "check",
      taskId: first,
      completed: false,
      title: "Build firmware",
      rank: 0,
    });
    return { workspaceId, ownerId, editorId, projectId, first, second, step };
  });
  const owner = t.withIdentity({ subject: ownerId });
  const editor = t.withIdentity({ subject: editorId });
  const scope = { workspaceId, projectId, url };
  const queue = () => owner.query(anyApi.dispatch.queue, { ...scope, tick: 1 });
  const claim = (key: string, operationId = crypto.randomUUID()) =>
    owner.mutation(anyApi.dispatch.claim, { ...scope, key, operationId });
  const tracked = () => owner.query(anyApi.links.tracked, { workspaceId, paginationOpts: { cursor: null, numItems: 10 } });
  return { t, owner, editor, workspaceId, ownerId, scope, queue, claim, tracked, first, second, step };
}

test("only the owner can assign. Ready work needs a project, tag, brief and outstanding checks", async () => {
  const { editor, scope, queue, t, step } = await fixture();
  await expect(editor.query(anyApi.dispatch.queue, { ...scope, tick: 1 })).rejects.toThrow("FORBIDDEN");
  const initial = await queue();
  expect(initial.next).toMatchObject({ publicId: "HW", title: "HW", checks: ["Verify pins"], description: "Review schematic" });
  expect(initial.eligible).toBe(2);
  expect(initial.skipped).toContainEqual(expect.objectContaining({ publicId: "noDescription", reason: "Add a description." }));
  await expect(
    editor.mutation(anyApi.dispatch.claim, { ...scope, key: initial.next.key, operationId: crypto.randomUUID() }),
  ).rejects.toThrow("FORBIDDEN");
  await t.run(({ db }) => db.patch(step, { completed: true }));
  expect((await queue()).next.publicId).toBe("FW");
});

test("rechecks the highest priority, dependencies, scope and independent step changes at claim time", async () => {
  const { t, claim, queue, first, second, step, ownerId, workspaceId } = await fixture();
  const initial = await queue();
  await t.run(({ db }) => db.patch(step, { title: "Verify new pinout", revision: 2 }));
  expect(await claim(initial.next.key)).toBeNull();
  const edited = await queue();
  await t.run(({ db }) => db.patch(second, { priority: "low", revision: 2 }));
  expect(await claim(edited.next.key)).toBeNull();
  expect((await queue()).next.publicId).toBe("FW");
  await t.run(({ db }) => db.patch(first, { tags: ["t3", "depends-on:HW"] }));
  expect((await queue()).next.publicId).toBe("HW");
  await t.run(({ db }) =>
    db.insert("preferences", {
      workspaceId,
      userId: ownerId,
      publicId: "prefs",
      ...recordVersion,
      timezone: "UTC",
      workHours: [],
      breaks: [],
      bufferMinutes: 0,
      notificationSettings: { enabled: false, native: false, webPush: false },
      autonomyPolicy: {
        planApplication: "automatic",
        lockManuallyMovedBlocks: true,
        excludedTaskPublicIds: ["HW"],
        excludedProjectPublicIds: [],
      },
      importFilters: [],
    }),
  );
  expect((await queue()).next).toBeUndefined();
});

test("a new P1 wins before a claim and waits for an existing reservation", async () => {
  const { t, owner, scope, queue, claim, first, second } = await fixture();
  await t.run(({ db }) => db.patch(second, { priority: "low" }));
  const preview = (await queue()).next;
  expect(preview.publicId).toBe("FW");
  await t.run(({ db }) => db.patch(second, { priority: "urgent" }));
  expect(await claim(preview.key)).toBeNull();
  await t.run(({ db }) => db.patch(second, { tags: ["t3", "depends-on:FW"] }));
  const prerequisite = (await queue()).next;
  expect(prerequisite.reasons).toContain("Needed for P1");
  const { publicId, brief } = await claim(prerequisite.key);
  expect(brief.publicId).toBe("FW");
  await t.run(({ db }) => db.patch(second, { tags: ["t3"] }));
  const args = { ...scope, publicId, key: brief.key };
  expect(await owner.query(anyApi.dispatch.canSend, args)).toBe(true);
  await t.run(({ db }) => db.patch(first, { status: "in_progress" }));
  expect(await owner.query(anyApi.dispatch.canSend, args)).toBe(false);
});

test("a reservation still needs the same authorized task, project and independent checks at delivery", async () => {
  const { t, owner, editor, scope, queue, claim, step, second, workspaceId } = await fixture();
  const { publicId, brief } = await claim((await queue()).next.key);
  const args = { ...scope, publicId, key: brief.key };
  const check = () => owner.query(anyApi.dispatch.canSend, args);
  expect(await check()).toBe(true);
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  try {
    expect(await check()).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
  await expect(editor.query(anyApi.dispatch.canSend, args)).rejects.toThrow("FORBIDDEN");
  expect(await owner.query(anyApi.dispatch.canSend, { ...args, url: url + "-other" })).toBe(false);
  expect(await owner.query(anyApi.dispatch.canSend, { ...args, key: "old-preview" })).toBe(false);
  await t.run(({ db }) => db.patch(step, { title: "Use pinout D", revision: 2 }));
  expect(await check()).toBe(false);
  await t.run(({ db }) => db.patch(step, { title: "Verify pins", revision: 3 }));
  expect(await check()).toBe(true);
  await t.run(({ db }) => applyTaskDomainCommand(db, workspaceId, {
    kind: "task.update", publicId: "HW", expectedRevision: 1, patch: { tags: [] },
  }));
  expect(await check()).toBe(false);
  expect((await queue()).active).toMatchObject({ publicId, confirmed: false, taskRevision: 2 });
  expect(await claim(brief.key)).toBeNull();
  expect((await t.run(({ db }) => db.get(second)))?.status).toBe("ready");
});

test("a reopened prerequisite or revoked autonomy blocks the reserved task without scanning the project", async () => {
  const { t, owner, scope, queue, claim, second, first, ownerId, workspaceId } = await fixture();
  await t.run(async ({ db }) => {
    await db.patch(second, { tags: ["t3", "depends-on:FW"] });
    await db.patch(first, { status: "done" });
  });
  const { publicId, brief } = await claim((await queue()).next.key);
  const args = { ...scope, publicId, key: brief.key };
  const read = () => owner.query(async ctx => {
    expect(await ctx.runQuery(anyApi.dispatch.canSend, args)).toBe(true);
    return (await ctx.meta.getTransactionMetrics()).bytesRead.used;
  });
  const before = await read();
  expect(before).toBeGreaterThan(0);
  await t.run(async ({ db }) => {
    for (let i = 0; i < 80; i++) {
      await db.insert("tasks", taskRecord(workspaceId, "extra-" + i, {
        projectId: scope.projectId, description: "x".repeat(1024), priority: "urgent", tags: ["t3"],
      }));
    }
  });
  expect(await read()).toBe(before);
  await t.run(({ db }) => db.patch(first, { status: "ready" }));
  expect(await owner.query(anyApi.dispatch.canSend, args)).toBe(false);
  await t.run(async ({ db }) => {
    await db.patch(first, { status: "done" });
    await db.insert("preferences", {
      workspaceId, userId: ownerId, publicId: "prefs", ...recordVersion, timezone: "UTC",
      workHours: [], notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [],
      autonomyPolicy: { planApplication: "automatic", lockManuallyMovedBlocks: true, excludedTaskPublicIds: ["HW"] },
    });
  });
  expect(await owner.query(anyApi.dispatch.canSend, args)).toBe(false);
});

test("one send permit survives concurrent desktops. Only that run can advance the queue and its result stays frozen", async () => {
  const { queue, claim, tracked, owner, workspaceId, scope } = await fixture();
  const key = (await queue()).next.key;
  const results = await Promise.all([claim(key), claim(key)]);
  const [won] = results.filter(Boolean);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await claim(key)).toBeNull();
  expect((await queue()).active.title).toBe("HW");
  expect((await tracked()).page).toHaveLength(0);
  const { publicId } = won;
  expect(await owner.query(anyApi.dispatch.canSend, { ...scope, key, publicId })).toBe(true);
  await owner.mutation(anyApi.dispatch.confirm, { workspaceId, publicId, runKey });
  expect(await owner.query(anyApi.dispatch.canSend, { ...scope, key, publicId })).toBe(false);
  expect((await tracked()).page).toEqual([expect.objectContaining({ publicId, runKey })]);
  const row = (await tracked()).page[0];
  const args = {
    workspaceId,
    publicId,
    expectedRevision: row.revision,
    previousAttempt: null,
    observation: { state: "completed", sourceUpdatedAt: 400 },
  };
  await expect(owner.mutation(anyApi.links.observe, args)).rejects.toThrow("INVALID_STATE");
  await expect(owner.mutation(anyApi.links.observe, { ...args, runKey: "b".repeat(64) })).rejects.toThrow("INVALID_STATE");
  await owner.mutation(anyApi.links.observe, { ...args, runKey });
  expect((await queue()).next.publicId).toBe("FW");
  expect((await tracked()).page).toHaveLength(0);
  const result = await owner.query(anyApi.agenda.nextUp, { workspaceId, localDate: "2027-01-01" });
  expect(result.tracked.map((x: { publicId: string }) => x.publicId)).toEqual(["HW"]);
  expect(await claim((await queue()).next.key)).toBeTruthy();
  await expect(owner.mutation(anyApi.links.observe, { ...args, runKey })).rejects.toThrow();
});

test("a manual handback during an uncertain delivery never automatically resends the task", async () => {
  const { queue, claim, owner, second, workspaceId, scope } = await fixture();
  const { publicId, brief } = await claim((await queue()).next.key);
  const active = (await queue()).active;
  await owner.mutation(anyApi.links.apply, {
    workspaceId,
    taskId: second,
    operationId: crypto.randomUUID(),
    command: { kind: "link.tracking", enabled: false, expectedRevision: active.revision, publicId },
  });
  expect(await owner.query(anyApi.dispatch.canSend, { ...scope, key: brief.key, publicId })).toBe(false);
  await expect(owner.mutation(anyApi.dispatch.confirm, { workspaceId, publicId, runKey })).rejects.toThrow();
  expect((await queue()).next.publicId).toBe("FW");
});

test("review mode, server holds, schedule boundaries and manual tracking are respected when claiming", async () => {
  const { t, ownerId, workspaceId, queue, claim, first, second } = await fixture();
  const key = (await queue()).next.key;
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  try {
    expect(await claim(key)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
  const prefs = await t.run(({ db }) =>
    db.insert("preferences", {
      workspaceId,
      userId: ownerId,
      publicId: "preferences",
      ...recordVersion,
      timezone: "UTC",
      workHours: [],
      notificationSettings: { enabled: false, native: false, webPush: false },
      autonomyPolicy: { planApplication: "review", lockManuallyMovedBlocks: true },
      importFilters: [],
    }),
  );
  expect(await claim(key)).toBeNull();
  const tomorrow = ([0, 1, 2, 3, 4, 5, 6] as const)[new Date().getUTCDay()];
  await t.run(({ db }) =>
    db.patch(prefs, {
      autonomyPolicy: {
        planApplication: "automatic",
        lockManuallyMovedBlocks: true,
        schedule: [{ weekday: tomorrow, startMinute: 120, endMinute: 180 }],
      },
    }),
  );
  expect(await queue()).toMatchObject({ hold: "Outside your scheduled hours.", wakeAt: expect.any(Number) });
  await t.run(async ({ db }) => {
    await db.delete(prefs);
    await db.insert("externalLinks", {
      workspaceId,
      taskId: second,
      publicId: "manual",
      ...recordVersion,
      provider: "t3",
      relationship: "reference",
      t3Tracking: { ownerId },
      canonicalUrl: url + "-other",
    });
  });
  expect((await queue()).next.publicId).toBe("FW");
  await t.run(({ db }) =>
    db.insert("externalLinks", {
      workspaceId,
      taskId: first,
      publicId: "manual-2",
      ...recordVersion,
      provider: "t3",
      relationship: "reference",
      t3Tracking: { ownerId },
      canonicalUrl: url,
    }),
  );
  expect((await queue()).hold).toMatch(/tracking/);
  expect(await claim(key)).toBeNull();
});

test("failures, pending questions and lost status never unlock the next assignment", async () => {
  const { owner, workspaceId, t, queue, claim, tracked } = await fixture();
  const { publicId } = await claim((await queue()).next.key);
  await owner.mutation(anyApi.dispatch.confirm, { workspaceId, publicId, runKey });
  const { revision } = (await tracked()).page[0];
  let previousAttempt = null;
  for (const state of ["running", "needs_input", "failed", "stopped", null]) {
    await owner.mutation(anyApi.links.observe, {
      workspaceId,
      publicId,
      expectedRevision: revision,
      runKey,
      previousAttempt,
      observation: state && { state, sourceUpdatedAt: 100 },
    });
    const value = await owner.query(anyApi.links.work, { workspaceId, publicId, revision });
    previousAttempt = value.unavailableAt ?? value.checkedAt;
    expect((await queue()).active.publicId).toBe(publicId);
  }
  await t.run(({ db }) =>
    applyTaskDomainCommand(db, workspaceId, {
      kind: "task.update",
      publicId: "HW",
      expectedRevision: 1,
      patch: { status: "done" },
    }),
  );
  await t.run(({ db }) => applyTaskDomainCommand(db, workspaceId, { kind: "task.reopen", publicId: "HW", expectedRevision: 2 }));
  expect((await tracked()).page).toEqual([]);
  const nextUp = await owner.query(anyApi.agenda.nextUp, { workspaceId, localDate: "2027-01-01" });
  expect(nextUp.tracked).toEqual([]);
  expect((await queue()).next.publicId).toBe("FW");
});

test("while assigned, the desktop reads only the active task and skips completed thread history", async () => {
  const { t, ownerId, owner, workspaceId, scope, queue, claim } = await fixture();
  const { publicId } = await claim((await queue()).next.key);
  await owner.mutation(anyApi.dispatch.confirm, { workspaceId, publicId, runKey });
  const read = () =>
    owner.query(async (ctx) => {
      const result = await ctx.runQuery(anyApi.dispatch.queue, { ...scope, tick: 1 });
      expect(result.active.publicId).toBe(publicId);
      const rows = await ctx.runQuery(anyApi.links.tracked, { workspaceId, paginationOpts: { numItems: 25, cursor: null } });
      expect(rows.isDone).toBe(true);
      expect(rows.page).toHaveLength(1);
      return (await ctx.meta.getTransactionMetrics()).bytesRead.used;
    });
  const initial = await read();
  await t.run(async ({ db }) => {
    for (let i = 0; i < 80; i++) {
      const id = "prior-" + i;
      const taskId = await db.insert(
        "tasks",
        taskRecord(workspaceId, id, { projectId: scope.projectId, description: "x".repeat(1024), tags: ["t3"] }),
      );
      await db.insert("externalLinks", {
        workspaceId,
        taskId,
        publicId: id,
        ...recordVersion,
        canonicalUrl: url,
        provider: "t3",
        relationship: "reference",
        autoAssigned: true,
        t3Tracking: { ownerId, assignment: { finished: true } },
      });
    }
  });
  expect(initial).toBeGreaterThan(0);
  expect(await read()).toBe(initial);
});

test("the same thread cannot be picked up by manual tracking during delivery", async () => {
  const { owner, workspaceId, queue, claim, first, second } = await fixture();
  const { publicId } = await claim((await queue()).next.key);
  const links = await owner.query(anyApi.links.list, { workspaceId, taskId: second, paginationOpts: { cursor: null, numItems: 10 } });
  expect(links.page[0]).toMatchObject({ publicId, automatic: true, work: {} });
  await owner.mutation(anyApi.links.apply, {
    workspaceId,
    taskId: first,
    operationId: crypto.randomUUID(),
    command: { kind: "link.add", publicId: "other-session", url },
  });
  await expect(
    owner.mutation(anyApi.links.apply, {
      workspaceId,
      taskId: first,
      operationId: crypto.randomUUID(),
      command: { kind: "link.tracking", publicId: "other-session", expectedRevision: 1, enabled: true },
    }),
  ).rejects.toThrow("THREAD_ASSIGNED");
});

test("imports and milestones require manual work, and large step lists are never truncated", async () => {
  const { t, queue, first, second, workspaceId } = await fixture();
  await t.run(async ({ db }) => {
    await db.patch(first, { source: { kind: "legacy", source: "import" } });
    await db.patch(second, { timeline: { milestone: true, dependsOn: [] } });
  });
  expect((await queue()).eligible).toBe(0);
  await t.run(async ({ db }) => {
    await db.patch(second, { timeline: undefined });
    for (let i = 0; i < 12; i++) {
      await db.insert("taskSteps", {
        ...recordVersion,
        workspaceId,
        publicId: "item-" + i,
        taskId: second,
        completed: false,
        title: "Check " + i,
        rank: i + 1,
      });
    }
  });
  expect((await queue()).eligible).toBe(0);
});

async function captainFixture(optIn = true) {
  const data = await fixture();
  const { owner, workspaceId, queue, claim, tracked, scope } = data;
  const { publicId } = await claim((await queue()).next.key);
  await owner.mutation(anyApi.dispatch.confirm, { workspaceId, publicId, runKey, ...(optIn && { captainQuestions: true }) });
  const { revision } = (await tracked()).page[0];
  const question = { id: "b".repeat(64), text: "Which board?", choices: ["A", "B"] };
  const link = { workspaceId, publicId, revision };
  const status = () => owner.query(anyApi.links.work, link);
  const answer = { workspaceId, taskPublicId: "HW", questionId: question.id, choice: "A" };
  const receipt = { ...link, runKey, questionId: question.id };
  const acquire = (patch = {}) => owner.mutation(anyApi.captainReplies.claim, { ...receipt, projectId: scope.projectId, ...patch });
  const observe = async (q: typeof question | null, at = 1) => {
    const now = await status();
    return owner.mutation(anyApi.links.observe, { workspaceId, publicId, expectedRevision: revision, runKey,
      previousAttempt: now.unavailableAt ?? now.checkedAt ?? null,
      observation: q && { state: "needs_input", sourceUpdatedAt: at, question: q } });
  };
  return { ...data, question, link, status, acquire, observe, answer, receipt };
}

test("Captain replies require opt-in and a valid question on a confirmed assignment", async () => {
  const off = await captainFixture(false);
  await expect(off.observe(off.question)).rejects.toThrow("INVALID_ARGUMENT");
  const { observe, question, owner, answer, editor, status } = await captainFixture();
  for (const patch of [{ choices: ["A"] }, { choices: ["A", "A"] }, { text: "raw\ntranscript" }, { id: "request-id" }]) {
    await expect(observe({ ...question, ...patch })).rejects.toThrow("INVALID_ARGUMENT");
  }
  await observe(question);
  const initial = await status();
  await observe(question, 2);
  expect(await status()).toEqual(initial);
  await expect(observe({ ...question, choices: ["B", "A"] }, 2)).rejects.toThrow("INVALID_ARGUMENT");
  await expect(editor.mutation(anyApi.captainReplies.answer, answer)).rejects.toThrow("FORBIDDEN");
  await observe(null);
  expect(await status()).not.toHaveProperty("question");
  await expect(owner.mutation(anyApi.captainReplies.answer, answer)).rejects.toThrow("INVALID_STATE");
});

test("phone and desktop races permit only one choice and a single delivery, including after an ambiguous result", async () => {
  const { question, observe, acquire, owner, status, receipt, answer } = await captainFixture();
  await observe(question);
  const choose = (choice: string) => owner.mutation(anyApi.captainReplies.answer, { ...answer, choice });
  const answers = await Promise.allSettled([choose("A"), choose("B")]);
  expect(answers.filter(r => r.status === "fulfilled")).toHaveLength(1);
  const { choice } = (await status()).reply;
  expect(await choose(choice)).toMatchObject({ state: "queued" });
  expect(await acquire({ runKey: "f".repeat(64) })).toBeNull();
  expect(await acquire({ revision: 0 })).toBeNull();
  const deliveries = await Promise.all([acquire(), acquire()]);
  expect(deliveries.filter(Boolean)).toEqual([{ choice }]);
  await owner.mutation(anyApi.captainReplies.finish, { ...receipt, sent: false });
  await observe(null);
  await observe(question, 2);
  expect((await status()).reply).toEqual({ choice, state: "uncertain" });
  expect(await acquire()).toBeNull();
  const next = { ...question, id: "c".repeat(64) };
  await observe(next, 3);
  expect((await status()).question).toEqual(next);
  expect(await status()).not.toHaveProperty("reply");
  await expect(choose(choice)).rejects.toThrow("INVALID_STATE");
  await expect(acquire()).rejects.toThrow("INVALID_STATE");
  await owner.mutation(anyApi.captainReplies.answer, { ...answer, questionId: next.id });
  expect(await acquire({ questionId: next.id })).toEqual({ choice: "A" });
  await owner.mutation(anyApi.captainReplies.finish, { ...receipt, questionId: next.id, sent: true });
  expect((await status()).reply.state).toBe("sent");
});
