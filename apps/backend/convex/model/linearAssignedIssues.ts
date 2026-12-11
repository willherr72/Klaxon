import { ConvexError } from "convex/values";

function invalid(): never {
  throw new ConvexError("INVALID_LINEAR_ASSIGNED_PAGE");
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function string(value: unknown) {
  if (typeof value !== "string") return invalid();
  return value;
}

// Source versions use UTC milliseconds. Check the calendar date as well as
// precision so JS date rollover cannot turn an invalid version into a newer one.
export function linearSourceInstant(value: unknown) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(string(value));
  if (!match) return invalid();
  const iso = match[1] + "." + (match[2] ?? "").padEnd(3, "0") + "Z";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== iso) return invalid();
  return ms;
}

const priorities = ["none", "urgent", "high", "normal", "low"] as const;

export function assignedIssue(value: unknown, viewerId: string, teamId: string) {
  const node = object(value);
  if (object(node.assignee).id !== viewerId || object(node.team).id !== teamId) return invalid();
  const priority = node.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority >= priorities.length) return invalid();
  const lifecycle = [node.completedAt, node.canceledAt, node.archivedAt];
  for (const field of lifecycle) {
    if (field !== null) linearSourceInstant(field);
  }
  return {
    kind: "issue" as const, issueId: string(node.id), teamId, assigneeId: viewerId,
    active: lifecycle.every(field => field === null), sourceUpdatedAt: linearSourceInstant(node.updatedAt),
    identifier: string(node.identifier), title: string(node.title), state: string(object(node.state).name),
    ...(typeof object(node.state).type === "string" && { stateType: object(node.state).type as string }),
    priority: priorities[priority], url: string(node.url),
    ...(node.dueDate === null ? {} : { deadlineDate: string(node.dueDate) }),
  };
}

export function assignedIssuesPage(value: unknown, teamId: string, requestCursor: string | null) {
  const response = object(value);
  // Only a complete, successful single-result envelope can advance this page.
  if (Object.keys(response).some(key => key !== "data" && key !== "extensions")) return invalid();
  const viewer = object(object(response.data).viewer);
  const viewerId = string(viewer.id);
  const connection = object(viewer.assignedIssues);
  if (!Array.isArray(connection.nodes)) return invalid();
  if (connection.nodes.length > 50) throw new ConvexError("LINEAR_PAGE_LIMIT");
  const { hasNextPage, endCursor } = object(connection.pageInfo);
  if (typeof hasNextPage !== "boolean" ||
      (endCursor !== null && (typeof endCursor !== "string" || !endCursor.length ||
        new TextEncoder().encode(endCursor).length > 16_384)) ||
      (hasNextPage && (endCursor === null || endCursor === requestCursor))) return invalid();
  return { viewerId, cursor: hasNextPage ? endCursor : null,
    changes: connection.nodes.map(node => assignedIssue(node, viewerId, teamId)) };
}
