import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { deadlineSource } from "./deadlineSource";
import type { AgentEndpoint } from "./agentEndpoints";
import { agentReason, portableAgentReceipt, requirePlanningOwner, type AgentGrant, type AgentOrigin } from "./agentOperations";
import { enforceAutonomy, ownerAutonomy } from "./autonomy";
import { zonedClock } from "./calendarTime";
import { hasOperationReceipt, runOperation } from "./operations";
import { taskByPublicId } from "./reads";
import { applyTaskDomainCommand, checkPublicId } from "./taskDomain";
import { taskInverse } from "./taskUndo";
import { deadline } from "./values";

/**
 * Deadline changes Dot proposes and the owner approves in Klaxon. Dot never writes a deadline: it records exactly which
 * cards, at which revisions, from which deadline to which. Only the workspace owner's own signed-in session can apply a
 * proposal, once, before it expires, and only the items the owner selected. Each applied item is an ordinary,
 * undoable task edit by the owner that changes the deadline and nothing else.
 */

type Task = Doc<"tasks">;
type Deadline = NonNullable<Task["deadline"]>;
type Proposal = Doc<"deadlineProposals">;

export const proposalLifetimeMs = 24 * 3_600_000;
export const maxProposalItems = 50;

const maybeDeadline = v.union(v.null(), deadline);


const change = v.object({ publicId: v.string(), expectedRevision: v.number(), deadline: maybeDeadline });
export const proposeDeadlinesArgs = v.object({
  reason: v.string(), operationId: v.string(), changes: v.array(change),
});
export const getDeadlineProposalArgs = v.object({ proposalPublicId: v.string() });
const directChange = v.object({ publicId: v.string(), expectedRevision: v.number(), expectedDeadline: maybeDeadline, deadline: maybeDeadline });
export const setDeadlinesArgs = v.object({ reason: v.string(), operationId: v.string(), changes: v.array(directChange) });

export const deadlineProposalEndpoints = [
  { name: "propose_deadline_changes", path: "deadlines/propose", handler: "deadlineProposals:propose", kind: "mutation",
    schema: proposeDeadlinesArgs, scope: "tasks:write",
    description: "Propose setting, changing or clearing the deadlines of up to 50 tasks, each at its current revision " +
      "(null clears; a date is {kind:'date',date}). Nothing changes until the workspace owner opens Dot in Klaxon and " +
      "approves the exact items they choose, within 24 hours. Planned dates, calendar events and Linear are never changed. " +
      "Use get_deadline_proposal to read the outcome." },
  { name: "set_deadlines", path: "deadlines/set", handler: "deadlineProposals:set", kind: "mutation",
    schema: setDeadlinesArgs, scope: "deadlines:write",
    description: "Only for deadlines the owner told you exactly how to set, change or clear (up to 50). Pass each task's " +
      "current revision and current deadline; all apply together or none do. Needs the owner's separate 'Change deadlines " +
      "directly' permission. For changes you infer yourself, use propose_deadline_changes instead. Each change is logged " +
      "and can be undone with undo_change. Planned dates, calendar events and Linear are never changed." },
  { name: "get_deadline_proposal", path: "deadlines/get", handler: "deadlineProposals:get", kind: "query",
    schema: getDeadlineProposalArgs, scope: "tasks:read",
    description: "Read a deadline proposal you made: pending, approved or rejected, whether it has expired, and for each " +
      "task whether it was applied, skipped because the task changed, or not selected by the owner." },
] as const satisfies readonly AgentEndpoint[];

export function sameDeadline(a: Task["deadline"] | null, b: Task["deadline"] | null) {
  if (!a || !b) return !a && !b;
  if (a.kind === "date") return b.kind === "date" && a.date === b.date;
  return b.kind === "instant" && a.at === b.at && (a.timezone ?? null) === (b.timezone ?? null);
}

function invalid(message: string): never {
  throw new ConvexError({ code: "INVALID_ARGUMENT", message });
}

function checkedDeadline(value: Deadline | null) {
  if (value === null) return null;
  if (value.kind === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date) || new Date(value.date + "T00:00:00Z").toISOString().slice(0, 10) !== value.date) {
      invalid("Use a real YYYY-MM-DD date");
    }
    return { kind: "date" as const, date: value.date };
  }
  if (!Number.isSafeInteger(value.at)) invalid("Use a UTC millisecond timestamp");
  if (value.timezone !== undefined) zonedClock(value.timezone);
  return { kind: "instant" as const, at: value.at, ...(value.timezone !== undefined && { timezone: value.timezone }) };
}

/** The evidence shown beside a change. Signals inform the owner; they never apply anything. */
function signalsFor(task: Task, after: Deadline | null) {
  const source = deadlineSource(task);
  const signals = [...(source ? ["source:" + source.source, ...source.signals] : ["no_deadline"])];
  const recommended = after === null && source?.source === "legacy_import" && source.signals.includes("equals_creation_time");
  return { signals, recommended };
}

export async function proposeAgentDeadlines(db: DatabaseWriter, grant: AgentGrant,
  { changes, reason, operationId }: Infer<typeof proposeDeadlinesArgs>, origin: AgentOrigin) {
  requirePlanningOwner(grant);
  const { workspace, workspaceId, actor, credential } = grant;
  const checkedReason = agentReason(reason);
  if (changes.length < 1 || changes.length > maxProposalItems) invalid(`Propose 1 to ${maxProposalItems} deadline changes`);
  if (new Set(changes.map(item => item.publicId)).size !== changes.length) invalid("Name each task once");
  const receipt = await runOperation(db, { workspace, actor, origin, operationId, action: "deadline.propose",
    input: { changes, reason: checkedReason },
  }, async ({ db, now }) => {
    const items = [];
    for (const item of changes) {
      checkPublicId(item.publicId);
      const task = await taskByPublicId(db, workspaceId, item.publicId);
      if (!task) throw new ConvexError({ code: "TASK_UNAVAILABLE", publicId: item.publicId });
      if (task.revision !== item.expectedRevision) {
        throw new ConvexError({ code: "REVISION_CONFLICT", publicId: item.publicId, currentRevision: task.revision });
      }
      if (task.status === "archived") throw new ConvexError({ code: "INVALID_STATE", publicId: item.publicId });
      const after = checkedDeadline(item.deadline);
      const before = task.deadline ?? null;
      if (sameDeadline(before, after)) invalid(`${item.publicId} already has that deadline`);
      items.push({ taskId: task._id, taskPublicId: task.publicId, expectedRevision: task.revision, before, after,
        ...signalsFor(task, after) });
    }
    const publicId = crypto.randomUUID();
    const id = await db.insert("deadlineProposals", { workspaceId, publicId, credentialId: credential._id, reason: checkedReason,
      state: "pending", items, expiresAt: now + proposalLifetimeMs, createdAt: now, updatedAt: now, revision: 1 });
    return { target: { kind: "deadline_proposal" as const, id }, targetPublicId: publicId, revision: 1, agentReason: checkedReason };
  });
  const proposal = await proposalByPublicId(db, workspaceId, receipt.targetPublicId);
  if (!proposal) throw new Error("Proposal is unavailable");
  return agentView(proposal, Date.now());
}

function proposalByPublicId(db: DatabaseReader, workspaceId: Id<"workspaces">, publicId: string) {
  return db.query("deadlineProposals").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
}

function agentView(proposal: Proposal, now: number) {
  const { publicId, state, reason, expiresAt, createdAt, revision, items, decision } = proposal;
  const results = new Map(decision?.results.map(result => [result.taskPublicId, result.outcome]));
  return { proposalPublicId: publicId, state, expired: state === "pending" && expiresAt <= now, reason, createdAt, expiresAt, revision,
    items: items.map(({ taskPublicId, expectedRevision, before, after, signals, recommended }) => ({ taskPublicId, expectedRevision,
      before, after, signals, recommended, ...(results.has(taskPublicId) && { outcome: results.get(taskPublicId) }) })),
    ownerAction: "The owner approves or rejects this in Klaxon, on the Dot page." };
}

export async function getAgentDeadlineProposal(db: DatabaseReader, grant: AgentGrant,
  { proposalPublicId }: Infer<typeof getDeadlineProposalArgs>) {
  requirePlanningOwner(grant);
  const proposal = await proposalByPublicId(db, grant.workspaceId, proposalPublicId);
  // Each credential reads only its own proposals.
  if (!proposal || proposal.credentialId !== grant.credential._id) throw new ConvexError("NOT_FOUND");
  return agentView(proposal, Date.now());
}

/**
 * The direct path: the owner told the agent exactly which deadlines to change, and authorized it to do so by granting
 * deadlines:write in Klaxon. Neither tool text, a claimed approval nor automatic planning mode can stand in for that
 * grant. Every task must still be at the revision and deadline the agent read; otherwise nothing changes.
 */
export async function setAgentDeadlines(db: DatabaseWriter, grant: AgentGrant,
  { changes, reason, operationId }: Infer<typeof setDeadlinesArgs>, origin: AgentOrigin) {
  requirePlanningOwner(grant);
  const { workspace, workspaceId, actor } = grant;
  const checkedReason = agentReason(reason);
  if (changes.length < 1 || changes.length > maxProposalItems) invalid(`Set 1 to ${maxProposalItems} deadlines`);
  if (new Set(changes.map(item => item.publicId)).size !== changes.length) invalid("Name each task once");
  // A retry of a completed request replays its receipts: the tasks have since moved on to new revisions.
  if (await hasOperationReceipt(db, workspaceId, actor, await itemOperationId(operationId, changes[0].publicId))) {
    const replayed = [];
    for (const item of changes) {
      replayed.push(await portableAgentReceipt(db, await runOperation(db, { workspace, actor, origin, action: "deadline.set",
        operationId: await itemOperationId(operationId, item.publicId), targetPublicId: item.publicId,
        expectedRevision: item.expectedRevision, input: { deadline: checkedDeadline(item.deadline), reason: checkedReason },
      }, async () => { throw new ConvexError({ code: "OPERATION_ID_CONFLICT" }); })));
    }
    return { changes: replayed };
  }
  const now = Date.now();
  const prepared = [];
  for (const item of changes) {
    checkPublicId(item.publicId);
    const task = await taskByPublicId(db, workspaceId, item.publicId);
    if (!task) throw new ConvexError({ code: "TASK_UNAVAILABLE", publicId: item.publicId });
    if (task.revision !== item.expectedRevision) {
      throw new ConvexError({ code: "REVISION_CONFLICT", publicId: item.publicId, currentRevision: task.revision });
    }
    if (!sameDeadline(task.deadline ?? null, item.expectedDeadline)) {
      throw new ConvexError({ code: "DEADLINE_CHANGED", publicId: item.publicId, deadline: task.deadline ?? null });
    }
    if (task.status === "archived") throw new ConvexError({ code: "INVALID_STATE", publicId: item.publicId });
    const after = checkedDeadline(item.deadline);
    if (sameDeadline(task.deadline ?? null, after)) invalid(`${item.publicId} already has that deadline`);
    prepared.push({ task, after });
  }
  // The owner's workspace scope still applies: excluded tasks and projects stay out of an agent's reach.
  await enforceAutonomy(db, workspaceId, prepared.map(({ task }) => task), now, "preview");
  const receipts = [];
  for (const { task, after } of prepared) {
    const receipt = await runOperation(db, { workspace, actor, origin, action: "deadline.set",
      operationId: await itemOperationId(operationId, task.publicId), targetPublicId: task.publicId, expectedRevision: task.revision,
      input: { deadline: after, reason: checkedReason },
    }, async ({ db }) => {
      const command = { kind: "task.update" as const, publicId: task.publicId, expectedRevision: task.revision, patch: { deadline: after } };
      const change = await applyTaskDomainCommand(db, workspaceId, command);
      return { ...change, beforeRevision: task.revision, agentReason: checkedReason, inverse: taskInverse(task, command, change.revision) };
    });
    receipts.push(await portableAgentReceipt(db, receipt));
  }
  return { changes: receipts };
}

/** Pending, unexpired proposals for the owner, each item with the task as it is now and whether it can still apply. */
export async function pendingDeadlineProposals(db: DatabaseReader, workspaceId: Id<"workspaces">, now: number) {
  const rows = await db.query("deadlineProposals").withIndex("by_workspace_state_created", q =>
    q.eq("workspaceId", workspaceId).eq("state", "pending")).order("desc").take(20);
  const { timezone } = await ownerAutonomy(db, workspaceId);
  return Promise.all(rows.filter(row => row.expiresAt > now).map(async row => {
    const credential = await db.get("agentCredentials", row.credentialId);
    return {
      publicId: row.publicId, revision: row.revision, reason: row.reason, createdAt: row.createdAt, expiresAt: row.expiresAt,
      timezone, agentLabel: credential?.label ?? "Dot",
      items: await Promise.all(row.items.map(async item => {
        const task = await db.get("tasks", item.taskId);
        const current = task && task.workspaceId === workspaceId ? task : null;
        const stale = !current || current.status === "archived" || current.revision !== item.expectedRevision ||
          !sameDeadline(current.deadline ?? null, item.before);
        return { taskPublicId: item.taskPublicId, title: current?.title ?? null, status: current?.status ?? null,
          plannedDate: current?.plannedDate ?? null, before: item.before, after: item.after, signals: item.signals,
          recommended: item.recommended && !stale, stale };
      })),
    };
  }));
}

/** A UUID (version 8) derived from the approval's operation ID and one task, so each applied item has its own receipt. */
async function itemOperationId(operationId: string, taskPublicId: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(operationId + "\u0000" + taskPublicId)));
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function decisionView(proposal: Proposal) {
  return { publicId: proposal.publicId, state: proposal.state, revision: proposal.revision,
    results: (proposal.decision?.results ?? []).map(({ taskPublicId, outcome }) => ({ taskPublicId, outcome })) };
}

/**
 * The owner's decision, from their own session. Approval applies each selected item whose task still has the
 * revision and deadline Dot saw, and skips the rest as stale. A proposal is decided once: repeating the same request
 * returns the same result, and any other request is refused.
 */
export async function decideDeadlineProposal(db: DatabaseWriter, workspace: Doc<"workspaces">, userId: Id<"users">,
  { publicId, expectedRevision, selected, operationId }: {
    publicId: string; expectedRevision: number; selected: string[]; operationId: string;
  }, decision: "approve" | "reject") {
  // Only the workspace owner decides, not another manager and never an agent credential.
  if (workspace.ownerId !== userId) throw new ConvexError({ code: "FORBIDDEN" });
  const proposal = await proposalByPublicId(db, workspace._id, publicId);
  if (!proposal) throw new ConvexError({ code: "NOT_FOUND" });
  if (proposal.state !== "pending") {
    if (proposal.decision?.operationId === operationId && proposal.decision.userId === userId) return decisionView(proposal);
    throw new ConvexError({ code: "PROPOSAL_DECIDED", state: proposal.state });
  }
  const now = Date.now();
  if (proposal.expiresAt <= now) throw new ConvexError({ code: "PROPOSAL_EXPIRED" });
  if (proposal.revision !== expectedRevision) throw new ConvexError({ code: "REVISION_CONFLICT", currentRevision: proposal.revision });
  const known = new Set(proposal.items.map(item => item.taskPublicId));
  if (new Set(selected).size !== selected.length || selected.some(id => !known.has(id))) invalid("Select tasks from this proposal");
  if (decision === "approve" && !selected.length) invalid("Select at least one change, or reject the proposal");
  const chosen = new Set(decision === "approve" ? selected : []);
  const results: NonNullable<Proposal["decision"]>["results"] = [];
  for (const item of proposal.items) {
    if (!chosen.has(item.taskPublicId)) { results.push({ taskPublicId: item.taskPublicId, outcome: "not_selected" }); continue; }
    const task = await db.get("tasks", item.taskId);
    if (!task || task.workspaceId !== workspace._id || task.status === "archived" || task.revision !== item.expectedRevision ||
        !sameDeadline(task.deadline ?? null, item.before)) {
      results.push({ taskPublicId: item.taskPublicId, outcome: "stale" });
      continue;
    }
    const applied = await runOperation(db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "deadline.change",
      operationId: await itemOperationId(operationId, item.taskPublicId), targetPublicId: item.taskPublicId,
      expectedRevision: item.expectedRevision, input: { proposal: publicId, deadline: item.after },
    }, async ({ db }) => {
      const command = { kind: "task.update" as const, publicId: item.taskPublicId, expectedRevision: item.expectedRevision,
        patch: { deadline: item.after } };
      const change = await applyTaskDomainCommand(db, workspace._id, command);
      return { ...change, beforeRevision: item.expectedRevision, inverse: taskInverse(task, command, change.revision) };
    });
    results.push({ taskPublicId: item.taskPublicId, outcome: "applied", activityEventId: applied.activityEventId });
  }
  await db.patch("deadlineProposals", proposal._id, { state: decision === "approve" ? "approved" : "rejected",
    decision: { userId, at: now, operationId, results }, updatedAt: now, revision: proposal.revision + 1 });
  return decisionView((await db.get("deadlineProposals", proposal._id))!);
}
