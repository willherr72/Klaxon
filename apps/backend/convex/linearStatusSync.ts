import { makeFunctionReference } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { owned } from "./connections";
import { validGrantedScopes } from "./model/connectionPolicy";
import { isSyncedStatus, pushLinearStatus, type PushResult } from "./model/linearStatus";
import { canSyncLinearStatus, runStatusPush } from "./model/linearStatusQueue";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { openProviderTokens } from "./model/providerTokens";

// Sends a task's status to the Linear issue it mirrors. See model/linearStatusQueue.ts for when a push is queued and
// linearSync.ts for the other direction.

const maxAttempts = 5;
const skipped = ["unlinked", "sync_off", "unsynced_status", "no_state"] as const;
const outcome = v.union(...(["updated", "unchanged", "not_found", "forbidden", "unauthorized", "transient", "rate_limited",
  ...skipped] as const).map(kind => v.literal(kind)));

type FinishArgs = { pushId: Id<"linearStatusPushes">; requestedAt: number; outcome: Infer<typeof outcome>;
  linearState?: string; sourceUpdatedAt?: number; retryAfterMs?: number };
const fn = {
  prepare: makeFunctionReference<"query", { pushId: Id<"linearStatusPushes"> }, Prepared>("linearStatusSync:prepare"),
  finish: makeFunctionReference<"mutation", FinishArgs, null>("linearStatusSync:finish"),
};

type Prepared = { kind: "gone" } | { kind: "skip"; requestedAt: number; reason: typeof skipped[number] } | {
  kind: "ready"; requestedAt: number; issueId: string; status: "ready" | "in_progress" | "waiting" | "done";
  envelope: Pick<Doc<"integrationSecrets">, "iv" | "sealed" | "revision">;
  binding: Pick<Doc<"integrationConnections">, "_id" | "workspaceId" | "provider" | "userId" | "accountId" |
    "requestedScopes" | "scopeIds" | "metadataPolicy">;
};

export const prepare = internalQuery({
  args: { pushId: v.id("linearStatusPushes") },
  handler: async ({ db }, { pushId }): Promise<Prepared> => {
    const row = await db.get("linearStatusPushes", pushId);
    if (!row || row.state !== "pending") return { kind: "gone" };
    const { requestedAt } = row;
    const link = await db.get("externalLinks", row.linkId);
    const task = await db.get("tasks", row.taskId);
    if (!link || !task || link.removedAt !== undefined || link.taskId !== task._id || link.provider !== "linear" ||
        link.relationship !== "managed_mirror" || link.connectionId !== row.connectionId || !link.externalObjectId ||
        task.workspaceId !== row.workspaceId) return { kind: "skip", requestedAt, reason: "unlinked" };
    const connection = await db.get("integrationConnections", row.connectionId);
    if (!canSyncLinearStatus(connection) || connection.workspaceId !== row.workspaceId) {
      return { kind: "skip", requestedAt, reason: "sync_off" };
    }
    if (!isSyncedStatus(task.status)) return { kind: "skip", requestedAt, reason: "unsynced_status" };
    const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
    if (!secret || secret._id !== connection.secretRef) return { kind: "skip", requestedAt, reason: "sync_off" };
    const { _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy } = connection;
    return { kind: "ready", requestedAt, issueId: link.externalObjectId, status: task.status,
      envelope: { iv: secret.iv, sealed: secret.sealed, revision: secret.revision },
      binding: { _id, workspaceId, provider, userId, accountId, requestedScopes, scopeIds, metadataPolicy } };
  },
});

export const finish = internalMutation({
  args: { pushId: v.id("linearStatusPushes"), requestedAt: v.number(), outcome,
    linearState: v.optional(v.string()), sourceUpdatedAt: v.optional(v.number()), retryAfterMs: v.optional(v.number()) },
  handler: async (ctx, { pushId, requestedAt, outcome, linearState, sourceUpdatedAt, retryAfterMs }) => {
    const { db, scheduler } = ctx;
    const row = await db.get("linearStatusPushes", pushId);
    if (!row) return null;
    const link = await db.get("externalLinks", row.linkId);
    if (!link) {
      await db.delete("linearStatusPushes", pushId);
      return null;
    }
    const now = Date.now();
    const sent = outcome === "updated" ? { pushedSourceUpdatedAt: sourceUpdatedAt, linearState } :
      outcome === "unchanged" ? { linearState } : {};
    if (outcome === "updated") {
      await db.insert("activityEvents", { workspaceId: row.workspaceId, publicId: crypto.randomUUID(), createdAt: now,
        actor: { kind: "integration", connectionId: row.connectionId }, origin: "integration", outcome: "applied",
        undoEligible: false, action: "linear.status_updated", target: { kind: "external_link", id: link._id },
        targetPublicId: link.publicId, reason: `Moved ${link.label ?? "the Linear issue"} to ${linearState}.` });
    }
    // A newer change arrived while this one was in flight: send it now.
    if (row.requestedAt > requestedAt) {
      const jobId = await scheduler.runAfter(0, runStatusPush, { pushId });
      await db.patch("linearStatusPushes", pushId, { ...sent, attempts: 0, jobId, outcome, updatedAt: now });
      return null;
    }
    const attempts = row.attempts + 1;
    if ((outcome === "transient" || outcome === "rate_limited") && attempts < maxAttempts) {
      const backoff = Math.min(60 * 60_000, 30_000 * 2 ** row.attempts);
      const delay = retryAfterMs !== undefined && Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
        ? Math.min(retryAfterMs, 6 * 60 * 60_000) : backoff;
      const jobId = await scheduler.runAfter(delay, runStatusPush, { pushId });
      await db.patch("linearStatusPushes", pushId, { attempts, jobId, outcome, updatedAt: now });
      return null;
    }
    const state = outcome === "updated" || outcome === "unchanged" ? "done" as const
      : (skipped as readonly string[]).includes(outcome) ? "skipped" as const : "failed" as const;
    await db.patch("linearStatusPushes", pushId, { ...sent, state, attempts, jobId: undefined, outcome, updatedAt: now });
    if (state === "failed") {
      await db.insert("activityEvents", { workspaceId: row.workspaceId, publicId: crypto.randomUUID(), createdAt: now,
        actor: { kind: "integration", connectionId: row.connectionId }, origin: "integration", outcome: "rejected",
        undoEligible: false, action: "linear.status_failed", target: { kind: "external_link", id: link._id },
        targetPublicId: link.publicId, reason: problemText(outcome, link.label) });
    }
    return null;
  },
});

function problemText(outcome: string, label?: string) {
  const issue = label ?? "the Linear issue";
  switch (outcome) {
    case "forbidden": return `Linear refused to update ${issue}. The stored key needs write access.`;
    case "unauthorized": return `Linear did not accept the stored key while updating ${issue}.`;
    case "not_found": return `Linear could not find ${issue}.`;
    case "no_state": return `The Linear team of ${issue} has no matching workflow state, such as Blocked.`;
    default: return `Klaxon could not reach Linear to update ${issue}.`;
  }
}

export function defineLinearStatusPush(send: typeof fetch) {
  return internalAction({
    args: { pushId: v.id("linearStatusPushes") },
    handler: async (ctx, { pushId }) => {
      const prepared = await ctx.runQuery(fn.prepare, { pushId });
      if (prepared.kind === "gone") return null;
      if (prepared.kind === "skip") {
        await ctx.runMutation(fn.finish, { pushId, requestedAt: prepared.requestedAt, outcome: prepared.reason });
        return null;
      }
      let result: PushResult;
      try {
        const tokens = await openProviderTokens(prepared.binding, prepared.envelope.revision, prepared.envelope);
        result = tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now() ? { kind: "unauthorized" }
          : await pushLinearStatus(send, tokens.accessToken, prepared.issueId, prepared.status);
      } catch {
        result = { kind: "transient" };
      }
      await ctx.runMutation(fn.finish, { pushId, requestedAt: prepared.requestedAt, outcome: result.kind,
        ...("state" in result && { linearState: result.state }),
        ...(result.kind === "updated" && { sourceUpdatedAt: result.sourceUpdatedAt }),
        ...(result.kind === "rate_limited" && result.retryAfterMs !== undefined && { retryAfterMs: result.retryAfterMs }) });
      return null;
    },
  });
}

export const run = defineLinearStatusPush((...args) => fetch(...args));

const target = { workspaceId: v.id("workspaces"), publicId: v.string() };

/** Status sync for one Linear connection: whether it is on, whether the stored key may write, and the last problem. */
export const get = query({
  args: target,
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection } = await owned(ctx, workspaceId, publicId);
    if (connection.provider !== "linear") throw new ConvexError({ code: "CONNECTION_UNAVAILABLE" });
    const canWrite = connection.requestedScopes?.includes("write") === true &&
      validGrantedScopes("linear", connection.requestedScopes, connection.grantedScopes);
    const recent = await ctx.db.query("linearStatusPushes").withIndex("by_workspace_connection_updated", q =>
      q.eq("workspaceId", workspaceId).eq("connectionId", connection._id)).order("desc").take(20);
    const last = recent.find(row => row.state === "failed" || (row.state === "skipped" && row.outcome === "no_state"));
    const lastSent = recent.find(row => row.state === "done");
    let problem: { text: string; at: number } | undefined;
    if (last && (!lastSent || last.updatedAt >= lastSent.updatedAt)) {
      const link = await ctx.db.get("externalLinks", last.linkId);
      problem = { text: problemText(last.outcome ?? "transient", link?.label), at: last.updatedAt };
    }
    return { publicId, revision: connection.revision, enabled: connection.linearStatusSync === true, canWrite,
      pending: recent.filter(row => row.state === "pending").length, ...(problem && { problem }) };
  },
});

/** Turns status sync on or off. Turning it on needs a stored key with write access; turning it off never does. */
export const setEnabled = mutation({
  args: { ...target, operationId: v.string(), expectedRevision: v.number(), enabled: v.boolean() },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, enabled }) => {
    const { workspace, userId, connection } = await owned(ctx, workspaceId, publicId);
    if (connection.provider !== "linear" || (connection.state !== "active" && connection.state !== "paused")) {
      throw new ConvexError({ code: "CONNECTION_UNAVAILABLE" });
    }
    if (enabled && !(connection.requestedScopes?.includes("write") &&
        validGrantedScopes("linear", connection.requestedScopes, connection.grantedScopes))) {
      throw new ConvexError({ code: "LINEAR_WRITE_REQUIRED" });
    }
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.setLinearStatusSync",
      targetPublicId: publicId, operationId, expectedRevision, input: { enabled } }, async ({ db, now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      // The connection revision stays put: scheduled Linear reads carry it, and this switch does not change what they read.
      await db.patch("integrationConnections", connection._id, { linearStatusSync: enabled ? true : undefined, updatedAt: now });
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision,
        revision: expectedRevision };
    });
  },
});
