import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { addLocalDays, zonedClock } from "../convex/model/calendarTime";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const day = 86_400_000;
const timezone = "America/Chicago";
const auth = { workspacePublicId: "deadlines", tokenHash: "e".repeat(64) };
/** A credential the owner also granted "Change deadlines directly". */
const granted = { workspacePublicId: "deadlines", tokenHash: "f".repeat(64) };
const op = () => crypto.randomUUID();

/**
 * Imported placeholders (deadline = creation time, no time zone), an imported date that may be real, a deadline set in
 * Klaxon, and a symposium card planned for a later day with a calendar block.
 */
async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/deadlineProposals.ts": () => import("../convex/deadlineProposals"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/activity.ts": () => import("../convex/activity"),
    "../convex/tasks.ts": () => import("../convex/tasks"),
    "../convex/agentHistory.ts": () => import("../convex/agentHistory"),
  } });
  const now = Date.now();
  const today = zonedClock(timezone).date(now);
  const created = now - 18 * day;
  const ids = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, auth.workspacePublicId);
    const { ownerId } = (await db.get("workspaces", workspaceId))!;
    const memberId = await db.insert("users", {});
    await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    await db.insert("memberships", { workspaceId, userId: memberId, publicId: "member", role: "planner", ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, publicId: "dot", label: "Dot",
      scopes: ["tasks:read", "tasks:write"], tokenHash: auth.tokenHash, expiresAt: now + 600_000, ...recordVersion });
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, publicId: "dot-direct", label: "Dot",
      scopes: ["tasks:read", "tasks:write", "activity:undo", "deadlines:write"], tokenHash: granted.tokenHash,
      expiresAt: now + 600_000, ...recordVersion });
    await db.insert("preferences", { workspaceId, userId: ownerId, publicId: "policy", ...recordVersion, timezone,
      workHours: [], breaks: [], bufferMinutes: 0,
      autonomyPolicy: { planApplication: "automatic", lockManuallyMovedBlocks: true, discretionaryMinutes: 0 },
      notificationSettings: { enabled: false, native: false, webPush: false }, importFilters: [] });
    const legacy = (publicId: string, at: number) => db.insert("tasks", taskRecord(workspaceId, publicId, { createdAt: created,
      updatedAt: created, source: { kind: "legacy", source: "linear", externalId: publicId.toUpperCase() }, deadline: { kind: "instant", at } }));
    await legacy("erd-393", created);
    await legacy("erd-1590", created);
    await legacy("rotation-stick", Date.parse("2026-06-01T17:00:00Z"));
    await db.insert("tasks", taskRecord(workspaceId, "klaxon-set", { deadline: { kind: "date", date: addLocalDays(today, 3) } }));
    const symposium = await db.insert("tasks", taskRecord(workspaceId, "symposium-prep", { plannedDate: addLocalDays(today, 1),
      priority: "urgent", deadline: { kind: "date", date: addLocalDays(today, 1) } }));
    await db.insert("timeBlocks", { workspaceId, publicId: "symposium-block", taskId: symposium, startAt: now + day,
      endAt: now + day + 3_600_000, localDate: addLocalDays(today, 1), timezone, origin: "manual", locked: true,
      ...recordVersion } as never);
    return { workspaceId, ownerId, memberId };
  });
  const owner = t.withIdentity({ subject: ids.ownerId });
  const member = t.withIdentity({ subject: ids.memberId });
  const propose = (changes: { publicId: string; expectedRevision: number; deadline: unknown }[], operationId = op()) =>
    t.mutation(anyApi.deadlineProposals.propose, { ...auth, reason: "Clear imported placeholders", operationId, changes });
  const read = (proposalPublicId: string) => t.query(anyApi.deadlineProposals.get, { ...auth, proposalPublicId });
  const pending = (as = owner) => as.query(anyApi.deadlineProposals.pending, { workspaceId: ids.workspaceId });
  const decide = (kind: "approve" | "reject", publicId: string, selected: string[], { as = owner, operationId = op(), expectedRevision = 1 } = {}) =>
    as.mutation(anyApi.deadlineProposals[kind], { workspaceId: ids.workspaceId, publicId, expectedRevision, selected, operationId });
  const set = (changes: { publicId: string; expectedRevision: number; expectedDeadline: unknown; deadline: unknown }[],
    { as = granted, operationId = op() } = {}) =>
    t.mutation(anyApi.deadlineProposals.set, { ...as, reason: "Will said: clear these and move klaxon-set to next week", operationId, changes });
  const task = (publicId: string) => t.run(async ({ db }) => (await db.query("tasks").collect()).find(row => row.publicId === publicId)!);
  const counts = () => t.run(async ({ db }) => ({ tasks: (await db.query("tasks").collect()).length,
    blocks: (await db.query("timeBlocks").collect()).length, events: (await db.query("calendarEvents").collect()).length }));
  return { t, ids, now, today, created, owner, member, propose, read, pending, decide, set, task, counts };
}

test("a single proposed clear waits for the owner, then changes only that deadline and can be undone", async () => {
  const f = await setup();
  const before = await f.task("erd-393");
  const counts = await f.counts();
  const proposal = await f.propose([{ publicId: "erd-393", expectedRevision: 1, deadline: null }]);
  expect(proposal).toMatchObject({ state: "pending", expired: false, items: [{ taskPublicId: "erd-393", before: before.deadline,
    after: null, recommended: true, signals: ["source:legacy_import", "imported_without_time_zone", "equals_creation_time"] }] });
  // Proposing wrote nothing to the task.
  expect(await f.task("erd-393")).toMatchObject({ revision: 1, deadline: before.deadline });

  const [shown] = await f.pending();
  expect(shown).toMatchObject({ publicId: proposal.proposalPublicId, agentLabel: "Dot", reason: "Clear imported placeholders",
    items: [{ taskPublicId: "erd-393", title: "erd-393", stale: false, recommended: true, after: null }] });

  const approved = await f.decide("approve", proposal.proposalPublicId, ["erd-393"]);
  expect(approved).toEqual({ publicId: proposal.proposalPublicId, state: "approved", revision: 2,
    results: [{ taskPublicId: "erd-393", outcome: "applied" }] });
  const after = await f.task("erd-393");
  expect(after).toMatchObject({ revision: 2, title: before.title, status: before.status });
  expect(after.deadline).toBeUndefined();
  expect(after.plannedDate).toBe(before.plannedDate);
  expect(await f.counts()).toEqual(counts);
  expect(await f.read(proposal.proposalPublicId)).toMatchObject({ state: "approved", items: [{ outcome: "applied" }] });
  expect(await f.pending()).toEqual([]);

  // The change is the owner's own edit, logged and undoable like any other.
  const event = await f.t.run(async ({ db }) => (await db.query("activityEvents").collect()).find(row => row.action === "deadline.change")!);
  expect(event).toMatchObject({ actor: { kind: "user", userId: f.ids.ownerId }, origin: "app", targetPublicId: "erd-393",
    undoEligible: true });
  await f.owner.mutation(anyApi.activity.undo, { workspaceId: f.ids.workspaceId, eventId: event._id, expectedRevision: 2,
    operationId: op() });
  expect(await f.task("erd-393")).toMatchObject({ revision: 3, deadline: before.deadline });
});

test("a bulk proposal pre-selects only imported placeholders and applies exactly what the owner selects", async () => {
  const f = await setup();
  const proposal = await f.propose([
    { publicId: "erd-393", expectedRevision: 1, deadline: null },
    { publicId: "erd-1590", expectedRevision: 1, deadline: null },
    { publicId: "rotation-stick", expectedRevision: 1, deadline: null },
    { publicId: "klaxon-set", expectedRevision: 1, deadline: { kind: "date", date: addLocalDays(f.today, 10) } },
  ]);
  expect(proposal.items.map((item: { taskPublicId: string; recommended: boolean }) => [item.taskPublicId, item.recommended]))
    .toEqual([["erd-393", true], ["erd-1590", true], ["rotation-stick", false], ["klaxon-set", false]]);
  const result = await f.decide("approve", proposal.proposalPublicId, ["erd-393", "klaxon-set"]);
  expect(result.results).toEqual([{ taskPublicId: "erd-393", outcome: "applied" }, { taskPublicId: "erd-1590", outcome: "not_selected" },
    { taskPublicId: "rotation-stick", outcome: "not_selected" }, { taskPublicId: "klaxon-set", outcome: "applied" }]);
  expect((await f.task("erd-393")).deadline).toBeUndefined();
  expect((await f.task("erd-1590")).deadline).toEqual({ kind: "instant", at: f.created });
  expect((await f.task("rotation-stick")).deadline).toEqual({ kind: "instant", at: Date.parse("2026-06-01T17:00:00Z") });
  expect((await f.task("klaxon-set")).deadline).toEqual({ kind: "date", date: addLocalDays(f.today, 10) });
  // The symposium card, its plan and its block were never part of it.
  expect(await f.task("symposium-prep")).toMatchObject({ revision: 1, plannedDate: addLocalDays(f.today, 1) });
});

test("Dot cannot approve its own proposal, and only the owner's session can", async () => {
  const f = await setup();
  const proposal = await f.propose([{ publicId: "erd-393", expectedRevision: 1, deadline: null }]);
  // No identity: the app mutation refuses. An agent has only its credential, which no app mutation accepts.
  await expect(f.t.mutation(anyApi.deadlineProposals.approve, { workspaceId: f.ids.workspaceId, publicId: proposal.proposalPublicId,
    expectedRevision: 1, selected: ["erd-393"], operationId: op() })).rejects.toThrow(/UNAUTHENTICATED/);
  // A workspace member who is not the owner cannot decide.
  await expect(f.decide("approve", proposal.proposalPublicId, ["erd-393"], { as: f.member })).rejects.toThrow(/FORBIDDEN/);
  expect(await f.pending(f.member)).toEqual([]);
  // Dot's general write still cannot touch the deadline, in automatic mode.
  await expect(f.t.mutation(anyApi.agentTasks.update, { ...auth, publicId: "erd-393", expectedRevision: 1, patch: { deadline: null },
    reason: "Try directly", operationId: op() })).rejects.toThrow("TASK_DEADLINE_PROTECTED");
  expect((await f.task("erd-393")).deadline).toEqual({ kind: "instant", at: f.created });
  expect(await f.read(proposal.proposalPublicId)).toMatchObject({ state: "pending" });
});

test("stale tasks are skipped, a decision happens once, and expired proposals cannot be approved", async () => {
  const f = await setup();
  const proposal = await f.propose([
    { publicId: "erd-393", expectedRevision: 1, deadline: null },
    { publicId: "erd-1590", expectedRevision: 1, deadline: null },
  ]);
  // The owner edits one task after Dot proposed: that item no longer matches and is skipped.
  await f.owner.mutation(anyApi.tasks.apply, { workspaceId: f.ids.workspaceId, operationId: op(),
    command: { kind: "task.update", publicId: "erd-1590", expectedRevision: 1, patch: { title: "Renamed" } } });
  expect((await f.pending())[0].items.map((item: { stale: boolean; recommended: boolean }) => [item.stale, item.recommended]))
    .toEqual([[false, true], [true, false]]);
  await expect(f.decide("approve", proposal.proposalPublicId, ["erd-393"], { expectedRevision: 2 })).rejects.toThrow(/REVISION_CONFLICT/);
  const operationId = op();
  const first = await f.decide("approve", proposal.proposalPublicId, ["erd-393", "erd-1590"], { operationId });
  expect(first.results).toEqual([{ taskPublicId: "erd-393", outcome: "applied" }, { taskPublicId: "erd-1590", outcome: "stale" }]);
  expect((await f.task("erd-1590")).deadline).toEqual({ kind: "instant", at: f.created });
  // Replaying the same approval returns the same result and changes nothing more; any other decision is refused.
  expect(await f.decide("approve", proposal.proposalPublicId, ["erd-393", "erd-1590"], { operationId })).toEqual(first);
  await expect(f.decide("approve", proposal.proposalPublicId, ["erd-393"])).rejects.toThrow(/PROPOSAL_DECIDED/);
  await expect(f.decide("reject", proposal.proposalPublicId, [])).rejects.toThrow(/PROPOSAL_DECIDED/);
  expect((await f.task("erd-393")).revision).toBe(2);
  const applied = await f.t.run(async ({ db }) => (await db.query("activityEvents").collect()).filter(row => row.action === "deadline.change"));
  expect(applied).toHaveLength(1);

  // An expired proposal is not shown and cannot be approved.
  const late = await f.propose([{ publicId: "rotation-stick", expectedRevision: 1, deadline: null }]);
  await f.t.run(async ({ db }) => {
    const row = (await db.query("deadlineProposals").collect()).find(item => item.publicId === late.proposalPublicId)!;
    await db.patch(row._id, { expiresAt: Date.now() - 1 });
  });
  expect(await f.pending()).toEqual([]);
  expect(await f.read(late.proposalPublicId)).toMatchObject({ state: "pending", expired: true });
  await expect(f.decide("approve", late.proposalPublicId, ["rotation-stick"])).rejects.toThrow(/PROPOSAL_EXPIRED/);
});

test("rejecting applies nothing, and proposals check their inputs", async () => {
  const f = await setup();
  const proposal = await f.propose([{ publicId: "erd-393", expectedRevision: 1, deadline: null }]);
  expect(await f.decide("reject", proposal.proposalPublicId, [])).toMatchObject({ state: "rejected",
    results: [{ taskPublicId: "erd-393", outcome: "not_selected" }] });
  expect((await f.task("erd-393")).revision).toBe(1);
  await expect(f.propose([{ publicId: "erd-393", expectedRevision: 9, deadline: null }])).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(f.propose([{ publicId: "klaxon-set", expectedRevision: 1, deadline: { kind: "date", date: addLocalDays(f.today, 3) } }]))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(f.propose([{ publicId: "klaxon-set", expectedRevision: 1, deadline: { kind: "date", date: "2026-02-30" } }]))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(f.propose([])).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(f.propose([{ publicId: "erd-393", expectedRevision: 1, deadline: null }, { publicId: "erd-393", expectedRevision: 1, deadline: null }]))
    .rejects.toThrow(/INVALID_ARGUMENT/);
  // Retrying a proposal with the same operation returns the same proposal instead of a second one.
  const operationId = op();
  const once = await f.propose([{ publicId: "erd-1590", expectedRevision: 1, deadline: null }], operationId);
  const again = await f.propose([{ publicId: "erd-1590", expectedRevision: 1, deadline: null }], operationId);
  expect(again.proposalPublicId).toBe(once.proposalPublicId);
  expect(await f.t.run(async ({ db }) => (await db.query("deadlineProposals").collect()).length)).toBe(2);
});

test("an exact instruction applies directly only with the owner's deadline grant, all together, and undoes", async () => {
  const f = await setup();
  const placeholder = { kind: "instant", at: f.created };
  const klaxonDate = { kind: "date", date: addLocalDays(f.today, 3) };
  const nextWeek = { kind: "date", date: addLocalDays(f.today, 7) };
  const changes = [
    { publicId: "erd-393", expectedRevision: 1, expectedDeadline: placeholder, deadline: null },
    { publicId: "klaxon-set", expectedRevision: 1, expectedDeadline: klaxonDate, deadline: nextWeek },
  ];
  // Without the grant, tasks:write is not enough, whatever the autonomy mode.
  await expect(f.set(changes, { as: auth })).rejects.toThrow(/FORBIDDEN/);
  // One stale item stops the whole batch.
  await expect(f.set([changes[0], { ...changes[1], expectedDeadline: nextWeek }])).rejects.toThrow(/DEADLINE_CHANGED/);
  await expect(f.set([changes[0], { ...changes[1], expectedRevision: 4 }])).rejects.toThrow(/REVISION_CONFLICT/);
  expect((await f.task("erd-393")).deadline).toEqual(placeholder);

  const operationId = op();
  const result = await f.set(changes, { operationId });
  expect(result.changes.map((receipt: { publicId: string; revision: number }) => [receipt.publicId, receipt.revision]))
    .toEqual([["erd-393", 2], ["klaxon-set", 2]]);
  expect((await f.task("erd-393")).deadline).toBeUndefined();
  expect((await f.task("klaxon-set")).deadline).toEqual(nextWeek);
  expect((await f.task("klaxon-set")).plannedDate).toBeUndefined();
  // A retry returns the same receipts and changes nothing more.
  expect(await f.set(changes, { operationId })).toEqual(result);
  const events = await f.t.run(async ({ db }) => (await db.query("activityEvents").collect()).filter(row => row.action === "deadline.set"));
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ actor: { kind: "agent" }, origin: "api", undoEligible: true,
    reason: "Will said: clear these and move klaxon-set to next week" });
  expect(await f.pending()).toEqual([]);

  // Dot can undo its own direct change.
  await f.t.mutation(anyApi.agentHistory.undo, { ...granted, eventPublicId: result.changes[0].activityEventPublicId,
    expectedRevision: 2, reason: "Will changed his mind", operationId: op() });
  expect((await f.task("erd-393")).deadline).toEqual(placeholder);
});

test("tasks the owner kept out of Dot's reach stay out of the direct path", async () => {
  const f = await setup();
  await f.t.run(async ({ db }) => {
    const policy = (await db.query("preferences").collect())[0];
    await db.patch(policy._id, { autonomyPolicy: { ...policy.autonomyPolicy, excludedTaskPublicIds: ["erd-393"] } });
  });
  await expect(f.set([{ publicId: "erd-393", expectedRevision: 1, expectedDeadline: { kind: "instant", at: f.created }, deadline: null }]))
    .rejects.toThrow(/AUTONOMY_OUT_OF_SCOPE/);
  expect((await f.task("erd-393")).deadline).toEqual({ kind: "instant", at: f.created });
});
