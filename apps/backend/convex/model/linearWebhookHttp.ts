import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import { httpAction, type ActionCtx } from "../_generated/server";
import { validateLinearChange, type WebhookChange } from "../linearSync";
import { readBoundedBytes } from "./agentHttp";
import { assignedIssue, linearSourceInstant } from "./linearAssignedIssues";
import { canonicalLinearWebhookId, openLinearWebhookSecret } from "./linearWebhookBinding";

export const linearWebhookPath = "/integrations/linear/webhook";
const maxBytes = 256 * 1024;
const maxAgeMs = 60_000;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid webhook object");
  return value as Record<string, unknown>;
}

// Linear serializes nullable fields sparsely. Verify the source timestamps,
// entity URL and workflow identity before treating omissions as snapshot data.
function hasIssueSnapshot(data: Record<string, unknown>, state: Record<string, unknown>) {
  return typeof data.createdAt === "string" && typeof data.url === "string" &&
    typeof state.id === "string" && state.id.length > 0 && data.stateId === state.id &&
    typeof state.type === "string" && linearSourceInstant(data.createdAt) <= linearSourceInstant(data.updatedAt);
}

// Only a verified body can enter this projection. No other user's assignee,
// issue metadata, description or actor is passed to the database function.
function project(event: Record<string, unknown>, accountId: string, scopeIds: string[],
  excludedObjectIds: string[]): WebhookChange | null {
  if (event.type !== "Issue") return null;
  if (event.action !== "create" && event.action !== "update" && event.action !== "remove") {
    throw new Error("Invalid issue action");
  }
  const data = object(event.data);
  const { id: issueId, teamId } = data;
  if (typeof issueId !== "string" || typeof teamId !== "string") throw new Error("Invalid issue identity");
  if (excludedObjectIds.includes(issueId)) return null;
  const previous = event.action === "update" && event.updatedFrom != null ? object(event.updatedFrom) : {};
  const previousTeam = previous.teamId === undefined ? teamId : previous.teamId;
  const previousScope = typeof previousTeam === "string" && scopeIds.includes(previousTeam);
  const selected = scopeIds.includes(teamId);
  if (!selected && !previousScope) return null;
  const nestedAssignee = data.assignee == null ? data.assignee : object(data.assignee).id;
  if (data.assigneeId !== undefined && nestedAssignee !== undefined && nestedAssignee !== data.assigneeId) {
    throw new Error("Inconsistent assignee");
  }
  // A signed previous assignment proves withdrawal even when Linear omits
  // the new nullable assignee. A sparse omission by itself proves nothing.
  let assigneeId = data.assigneeId === undefined ? nestedAssignee : data.assigneeId;
  if (assigneeId === undefined && previous.assigneeId === accountId) assigneeId = null;
  if (event.action === "remove") {
    // The entity may have last been edited before an intervening poll. Use
    // the time of the removal action, never the time of a delivery attempt.
    return { kind: "deleted", issueId, teamId, sourceUpdatedAt: linearSourceInstant(event.createdAt),
      ownerObserved: assigneeId === accountId };
  }
  // Wait for a signed remove instead of publishing a trashed snapshot as active.
  if (data.trashed === true) return null;
  if (assigneeId !== null && (typeof assigneeId !== "string" || !assigneeId)) throw new Error("Invalid assignee");
  if (!selected || assigneeId !== accountId) {
    const previousAssignee = previous.assigneeId === undefined ? assigneeId : previous.assigneeId;
    return { kind: "unassigned", issueId, teamId: selected ? teamId : previousTeam as string,
      sourceUpdatedAt: linearSourceInstant(data.updatedAt), ownerObserved: previousScope && previousAssignee === accountId };
  }
  const state = object(data.state);
  const closedState = state.type === "completed" || state.type === "canceled";
  const openState = ["triage", "backlog", "unstarted", "started"].some(type => state.type === type);
  const full = hasIssueSnapshot(data, state);
  const lifecycle = [data.completedAt, data.canceledAt, data.archivedAt];
  const markedInactive = closedState || lifecycle.some(value => value != null);
  // An open workflow state alone says nothing about whether the issue was archived.
  if (lifecycle.includes(undefined) && !markedInactive && !(openState && (full || data.archivedAt === null))) {
    throw new Error("Incomplete issue lifecycle");
  }
  if (data.dueDate === undefined && !full) throw new Error("Incomplete issue deadline");
  const snapshot = assignedIssue({ id: issueId, team: { id: teamId }, assignee: { id: assigneeId },
    updatedAt: data.updatedAt, archivedAt: data.archivedAt ?? null, completedAt: data.completedAt ?? null,
    canceledAt: data.canceledAt ?? null, identifier: data.identifier, title: data.title, state,
    priority: data.priority, dueDate: data.dueDate ?? null, url: data.url ?? event.url }, accountId, teamId);
  return { ...snapshot, active: snapshot.active && !closedState };
}

function response(status: number) {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

async function deliver(ctx: ActionCtx, raw: Uint8Array<ArrayBuffer>, signature: string, event: Record<string, unknown>) {
  // The sole use of unverified contents is a bounded lookup by webhook UUID.
  const webhookId = event.webhookId;
  if (typeof webhookId !== "string" || canonicalLinearWebhookId(webhookId) !== webhookId) return response(401);
  const binding = await ctx.runQuery(internal.linearWebhooks.lookup, { webhookId });
  if (!binding) return response(401);
  const signingSecret = await openLinearWebhookSecret(binding);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const mac = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
  if (!await crypto.subtle.verify("HMAC", key, mac, raw)) return response(401);
  if (event.webhookId !== binding.proof.webhookId || event.organizationId !== binding.proof.organizationId ||
      typeof event.webhookTimestamp !== "number" || !Number.isSafeInteger(event.webhookTimestamp) ||
      Math.abs(Date.now() - event.webhookTimestamp) > maxAgeMs) return response(401);
  let change: WebhookChange | null;
  try {
    change = project(event, binding.accountId, binding.scopeIds, binding.excludedObjectIds);
    if (change) validateLinearChange(change, change.teamId);
  } catch { return response(400); }
  if (!change) return response(200);
  const accepted = await ctx.runMutation(internal.linearSync.applyWebhook, { proof: binding.proof, change });
  return response(accepted ? 200 : 401);
}

export const linearWebhook = httpAction(async (ctx, request) => {
  if (new URL(request.url).search) return response(400);
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return response(415);
  }
  const signature = request.headers.get("linear-signature") ?? "";
  if (!/^[0-9a-f]{64}$/i.test(signature)) return response(401);
  let raw: Uint8Array<ArrayBuffer>;
  let event: Record<string, unknown>;
  try {
    raw = await readBoundedBytes(request, maxBytes);
    event = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  } catch (error) {
    return response(error instanceof ConvexError && error.data === "PAYLOAD_TOO_LARGE" ? 413 : 400);
  }
  try {
    return await deliver(ctx, raw, signature, event);
  } catch (error) {
    return response(error instanceof ConvexError && error.data === "LINEAR_VERSION_CONFLICT" ? 409 : 500);
  }
});
