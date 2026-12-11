import { makeFunctionReference } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type DatabaseReader, type MutationCtx, type QueryCtx } from "./_generated/server";
import { recordCheckpoint } from "./integrationSync";
import { addLocalDays } from "./model/calendarTime";
import { providerTitleDigest } from "./model/connectionPolicy";
import { assignedIssuesPage } from "./model/linearAssignedIssues";
import { klaxonStatusForLinear } from "./model/linearStatus";
import { canSyncLinearStatus, klaxonStatusWins } from "./model/linearStatusQueue";
import { linearWebhookProof, requireCurrentLinearWebhook } from "./model/linearWebhookBinding";
import type { UsageCheck } from "./model/integrationCadenceJobs";
import { applyTaskDomainCommand } from "./model/taskDomain";
import { taskInverse } from "./model/taskUndo";
import { priority } from "./model/values";

const identity = { issueId: v.string(), teamId: v.string(), sourceUpdatedAt: v.number() };
const issue = v.object({
  ...identity, kind: v.literal("issue"), assigneeId: v.union(v.string(), v.null()), active: v.boolean(),
  identifier: v.string(), title: v.string(), state: v.string(), stateType: v.optional(v.string()), priority: v.optional(priority),
  deadlineDate: v.optional(v.string()), url: v.optional(v.string()),
});
const change = v.union(v.object({ ...identity, kind: v.literal("deleted") }), issue);
const webhookChange = v.union(issue, v.object({ ...identity,
  kind: v.union(v.literal("deleted"), v.literal("unassigned")), ownerObserved: v.boolean() }));
export type WebhookChange = Infer<typeof webhookChange>;
type Change = Infer<typeof change> | WebhookChange;
type Mirror = Doc<"externalLinks">;
type Metadata = Pick<Mirror, "label" | "cached" | "canonicalUrl">;
const normalizedPage = makeFunctionReference<"mutation">("linearSync:applyPage");
export const pageScope = v.object({ workspaceId: v.id("workspaces"), connectionId: v.id("integrationConnections"),
  expectedConnectionRevision: v.number(), expectedCheckpointRevision: v.number(), teamId: v.string() });

async function requireRequestCursor(ctx: Pick<QueryCtx, "runQuery">, scope: Infer<typeof pageScope>, cursor: string | null) {
  const { workspaceId, connectionId, expectedConnectionRevision, teamId } = scope;
  const saved = await ctx.runQuery(internal.integrationSync.read, { workspaceId, connectionId, expectedConnectionRevision,
    stream: "assigned_issues", scopeId: teamId });
  if (saved.revision !== scope.expectedCheckpointRevision || saved.cursor !== cursor) {
    throw new ConvexError("LINEAR_CHECKPOINT_CONFLICT");
  }
}

export function validateLinearChange(change: Change, teamId: string) {
  const id = /^[A-Za-z0-9._:@/+~=-]{1,512}$/u;
  if (change.teamId !== teamId || !id.test(change.issueId) ||
      !Number.isSafeInteger(change.sourceUpdatedAt) || change.sourceUpdatedAt < 0) {
    throw new ConvexError("INVALID_LINEAR_CHANGE");
  }
  if (change.kind !== "issue") return;
  for (const [value, maximum] of [[change.identifier, 128], [change.title, 512], [change.state, 128]] as const) {
    if (!value.trim() || value.length > maximum || /[\x00-\x1f\x7f]/u.test(value)) throw new ConvexError("INVALID_LINEAR_CHANGE");
  }
  if (change.assigneeId !== null && !id.test(change.assigneeId)) throw new ConvexError("INVALID_LINEAR_CHANGE");
  if (change.stateType !== undefined && !/^[a-z]{1,32}$/u.test(change.stateType)) throw new ConvexError("INVALID_LINEAR_CHANGE");
  if (change.deadlineDate !== undefined) addLocalDays(change.deadlineDate, 0);
  if (change.url !== undefined) {
    if (change.url.length > 2048 || !/^https:\/\/linear\.app\/[^\s\\?#]+$/u.test(change.url)) throw new ConvexError("INVALID_LINEAR_URL");
    const url = new URL(change.url);
    if (url.origin !== "https://linear.app") throw new ConvexError("INVALID_LINEAR_URL");
  }
}

export async function importFilters(db: DatabaseReader, connection: Doc<"integrationConnections">) {
  const prefs = await db.query("preferences").withIndex("by_workspace_user", q =>
    q.eq("workspaceId", connection.workspaceId).eq("userId", connection.userId)).unique();
  return prefs?.importFilters.filter(f => f.provider === "linear" &&
    (f.connectionId === undefined || f.connectionId === connection._id)) ?? [];
}

// Read the cursor, selection and sealed envelope from the same authorized snapshot.
type PreparedPoll = { state: "deferred" | "exhausted"; retryAt: number | null } | {
  state: "ready"; cursor: string | null; usageCheck?: UsageCheck; envelope: Pick<Doc<"integrationSecrets">, "iv" | "sealed" | "revision">;
  binding: Pick<Doc<"integrationConnections">, "_id" | "workspaceId" | "provider" | "userId" | "accountId" |
    "requestedScopes" | "scopeIds" | "metadataPolicy">;
};

export const preparePoll = internalQuery({
  args: pageScope,
  handler: async (ctx, { teamId, expectedCheckpointRevision, ...address }): Promise<PreparedPoll> => {
    const checkpoint = await ctx.runQuery(internal.integrationSync.read, { ...address,
      stream: "assigned_issues", scopeId: teamId });
    if (checkpoint.revision !== expectedCheckpointRevision) throw new ConvexError("LINEAR_CHECKPOINT_CONFLICT");
    if (checkpoint.state === "deferred" || checkpoint.state === "exhausted") {
      return { state: checkpoint.state, retryAt: checkpoint.retryAt };
    }
    const connection = await ctx.db.get("integrationConnections", address.connectionId);
    if (!connection || (await importFilters(ctx.db, connection)).some(f => f.scopeIds && !f.scopeIds.includes(teamId))) {
      throw new ConvexError("INTEGRATION_UNAVAILABLE");
    }
    const envelope = await ctx.runQuery(internal.integrationSecrets.readSealed, address);
    const { _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy } = connection;
    return { state: "ready", cursor: checkpoint.cursor, ...(checkpoint.usageCheck && { usageCheck: checkpoint.usageCheck }), envelope, binding: {
      _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy } } as const;
  },
});

function sameMetadata(left: Metadata, right: Metadata) {
  return left.label === right.label && left.canonicalUrl === right.canonicalUrl &&
    left.cached?.title === right.cached?.title && left.cached?.status === right.cached?.status &&
    left.cached?.priority === right.cached?.priority && left.cached?.deadlineDate === right.cached?.deadlineDate;
}

async function reconcile(ctx: Pick<MutationCtx, "db" | "scheduler">, connection: Doc<"integrationConnections">, change: Change) {
  const { db } = ctx;
  const { workspaceId, _id: connectionId } = connection;
  const externalObjectId = change.issueId;
  const version = await db.query("linearIssueVersions").withIndex("by_workspace_connection_issue", q =>
    q.eq("workspaceId", workspaceId).eq("connectionId", connectionId).eq("externalObjectId", externalObjectId)).unique();
  if (version && change.sourceUpdatedAt < version.sourceUpdatedAt) return;
  const link = await db.query("externalLinks").withIndex("by_workspace_connection_external_id", q =>
    q.eq("workspaceId", workspaceId).eq("connectionId", connectionId).eq("externalObjectId", externalObjectId)
      .eq("relationship", "managed_mirror")).unique();
  // Team-wide hooks also deliver other users' issues. Only retain a new
  // withdrawal watermark when the event proves this account held the issue.
  if (!version && !link && "ownerObserved" in change && !change.ownerObserved) return;
  const task = link && await db.get("tasks", link.taskId);
  if (link && (link.provider !== "linear" || task?.workspaceId !== workspaceId)) throw new ConvexError("INVALID_MANAGED_MIRROR");
  const assigned = change.kind === "issue" && change.assigneeId === connection.accountId;
  const eligible = assigned && change.active;
  const disposition = eligible ? "assigned" : change.kind === "deleted" ? "deleted" : "inactive";
  const inactiveAssigned = disposition === "inactive" ? assigned : undefined;
  const metadata: Metadata = assigned
    ? { label: change.identifier, canonicalUrl: change.url,
      cached: { title: change.title, status: change.state, priority: change.priority, deadlineDate: change.deadlineDate } }
    : { label: link?.label, canonicalUrl: link?.canonicalUrl, cached: { ...link?.cached,
      status: change.kind === "deleted" ? "Deleted" : "Unassigned" } };
  if (version?.sourceUpdatedAt === change.sourceUpdatedAt) {
    // Older inactive watermarks recorded only the status from the closing observation.
    // An authorized replay can fill the missing fields once, after checking that status.
    const legacyInactive = version.disposition === "inactive" && version.inactiveAssigned === undefined;
    if (version.disposition !== disposition || (!legacyInactive && version.inactiveAssigned !== inactiveAssigned) ||
        (link && (legacyInactive ? link.cached?.status !== metadata.cached?.status : !sameMetadata(link, metadata)))) {
      throw new ConvexError("LINEAR_VERSION_CONFLICT");
    }
    if (!legacyInactive) return;
  }
  const now = Date.now();
  const event = { workspaceId, actor: { kind: "integration", connectionId }, origin: "integration", createdAt: now,
    outcome: "applied", undoEligible: false } as const;
  if (link && !sameMetadata(link, metadata)) {
    await db.patch(link._id, { ...metadata, updatedAt: now, refreshedAt: now, revision: link.revision + 1 });
    const patch = (["priority", "deadlineDate"] as const)
      .filter(field => link.cached?.[field] !== metadata.cached?.[field]).map(field => ({ field }));
    const reason = patch.length ? "Source " + patch.map(({field}) => field === "deadlineDate" ? "deadline" : "priority").join(" and ") + " changed." : undefined;
    await db.insert("activityEvents", { ...event, publicId: crypto.randomUUID(),
      action: eligible ? "linear.mirror_refreshed" : disposition === "deleted" ? "linear.mirror_deleted" : "linear.mirror_inactive",
      target: { kind: "external_link", id: link._id }, targetPublicId: link.publicId,
      beforeRevision: link.revision, afterRevision: link.revision + 1, patch, reason });
  } else if (!link && eligible) {
    const core = { workspaceId, revision: 1, createdAt: now, updatedAt: now };
    const taskId = await db.insert("tasks", { ...core, publicId: crypto.randomUUID(), title: change.title,
      status: "inbox", priority: "none", rank: 0, source: { kind: "integration", connectionId } });
    const publicId = crypto.randomUUID();
    const id = await db.insert("externalLinks", { ...core, ...metadata, publicId, taskId, connectionId,
      externalObjectId, provider: "linear", relationship: "managed_mirror", refreshedAt: now,
      importedTaskTitleDigest: await providerTitleDigest(change.title) });
    await db.insert("activityEvents", { ...event, publicId: crypto.randomUUID(), action: "linear.mirror_created",
      target: { kind: "external_link", id }, targetPublicId: publicId, afterRevision: 1 });
  }
  // Status sync: a workflow state change in Linear moves the task, unless Klaxon's own newer change is on its way.
  let followed = false;
  if (link && task && change.kind === "issue" && assigned && change.stateType !== undefined && canSyncLinearStatus(connection) &&
      link.removedAt === undefined && link.cached?.status !== undefined && link.cached.status !== change.state &&
      !(await klaxonStatusWins(db, link, change.sourceUpdatedAt))) {
    const status = klaxonStatusForLinear({ name: change.state, type: change.stateType });
    if (status && status !== task.status && task.status !== "archived" && !(status === "ready" && task.status === "inbox")) {
      const reason = `Linear moved ${change.identifier} to ${change.state}.`;
      const command = { kind: "task.update", publicId: task.publicId, expectedRevision: task.revision, patch: { status } } as const;
      const applied = await applyTaskDomainCommand(db, workspaceId, command, { fromLinear: true, scheduler: ctx });
      const eventId = await db.insert("activityEvents", { ...event, publicId: crypto.randomUUID(), action: "linear.task_status",
        target: applied.target, targetPublicId: task.publicId, beforeRevision: task.revision, afterRevision: applied.revision,
        patch: [{ field: "status" }], reason, undoEligible: true });
      await db.insert("taskUndoChanges", { workspaceId, eventId, ...taskInverse(task, command, applied.revision)! });
      followed = true;
    }
  }
  if (!followed && connection.inactiveIssueAction === "waiting" && version?.disposition === "assigned" && disposition === "inactive" &&
      link?.removedAt === undefined && task?.source?.kind === "integration" && task.source.connectionId === connectionId &&
      task.status === "inbox" && task.revision === 1) {
    const reason = "The Linear issue is no longer active or assigned to this account.";
    const command = { kind: "task.update", publicId: task.publicId, expectedRevision: task.revision,
      patch: { status: "waiting", waitingReason: reason } } as const;
    const applied = await applyTaskDomainCommand(db, workspaceId, command);
    const eventId = await db.insert("activityEvents", { ...event, publicId: crypto.randomUUID(), action: "linear.task_waiting",
      target: applied.target, targetPublicId: task.publicId, beforeRevision: task.revision, afterRevision: applied.revision,
      patch: [{ field: "status" }, { field: "waitingReason" }], reason, undoEligible: true });
    await db.insert("taskUndoChanges", { workspaceId, eventId, ...taskInverse(task, command, applied.revision)! });
  }
  const watermark = { sourceUpdatedAt: change.sourceUpdatedAt, disposition, inactiveAssigned } as const;
  if (version) await db.patch(version._id, watermark);
  else await db.insert("linearIssueVersions", { workspaceId, connectionId, externalObjectId, ...watermark });
}

// A trusted transport normalizes a page from one team. Recording the checkpoint in this
// transaction enforces the selected connection, scope, retry window and cursor revision.
export const applyPage = internalMutation({
  args: { ...pageScope.fields, viewerId: v.string(), cursor: v.union(v.string(), v.null()),
    requestCursor: v.optional(v.union(v.string(), v.null())), changes: v.array(change) },
  handler: async (ctx, args): Promise<{ revision: number }> => {
    const { workspaceId, connectionId, expectedCheckpointRevision, expectedConnectionRevision } = args;
    if (args.changes.length > 50) throw new ConvexError("LINEAR_PAGE_LIMIT");
    const { revision, connection } = await recordCheckpoint(ctx, { workspaceId, connectionId, expectedCheckpointRevision,
      expectedConnectionRevision, scopeId: args.teamId, stream: "assigned_issues", outcome: { kind: "success", cursor: args.cursor } }, args.requestCursor);
    if (connection.accountId !== args.viewerId) throw new ConvexError("INTEGRATION_UNAVAILABLE");
    const filters = await importFilters(ctx.db, connection);
    for (const item of args.changes) {
      validateLinearChange(item, args.teamId);
      if (filters.some(f => (f.scopeIds && !f.scopeIds.includes(item.teamId)) || f.excludedObjectIds?.includes(item.issueId))) continue;
      await reconcile(ctx, connection, item);
    }
    return { revision };
  },
});

export const applyWebhook = internalMutation({
  args: { proof: linearWebhookProof, change: webhookChange },
  handler: async (ctx, { proof, change }): Promise<boolean> => {
    const connection = await requireCurrentLinearWebhook(ctx, proof);
    if (!connection) return false;
    if (!connection.scopeIds.includes(change.teamId)) return true;
    const filters = await importFilters(ctx.db, connection);
    if (filters.some(f => (f.scopeIds && !f.scopeIds.includes(change.teamId)) ||
        f.excludedObjectIds?.includes(change.issueId))) return true;
    validateLinearChange(change, change.teamId);
    if (change.kind === "issue" && change.assigneeId !== connection.accountId) {
      throw new ConvexError("INVALID_LINEAR_CHANGE");
    }
    await reconcile(ctx, connection, change);
    return true;
  },
});

// The caller supplies the exact "after" used to obtain this response.
export const applyGraphPage = internalMutation({
  args: { ...pageScope.fields, requestCursor: v.union(v.string(), v.null()), graphPage: v.any() },
  handler: async (ctx, { requestCursor, graphPage, ...scope }): Promise<{ revision: number }> => {
    await requireRequestCursor(ctx, scope, requestCursor);
    const page = assignedIssuesPage(graphPage, scope.teamId, requestCursor);
    return ctx.runMutation(normalizedPage, { ...scope, ...page, requestCursor });
  },
});
