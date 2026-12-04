import type { DataModelFromSchemaDefinition, GenericDatabaseReader } from "convex/server";
import { ConvexError, type GenericId } from "convex/values";
import { mergedStream, stream } from "convex-helpers/server/stream";
import schema from "../schema";
import { MAX_BACKUP_BYTES } from "./backupFormat";
import { sha256 } from "./operations";
import { boundedPage, decodeCursor, invalidCursor, type Page } from "./pagination";

type Model = DataModelFromSchemaDefinition<typeof schema>;
type Reader = GenericDatabaseReader<Model>;
type WorkspaceId = GenericId<"workspaces">;
type Task = Model["tasks"]["document"];

export const taskPriorities = ["urgent", "high", "normal", "low", "none"] as const;
export const activeTaskStatuses = ["inbox", "ready", "in_progress", "waiting"] as const;

function earlierPlannedStream(db: Reader, workspaceId: WorkspaceId, before: string) {
  const sources = activeTaskStatuses.map(status => stream(db, schema).query("tasks").withIndex("by_workspace_status_planned_rank",
    q => q.eq("workspaceId", workspaceId).eq("status", status).gt("plannedDate", "").lt("plannedDate", before)));
  return mergedStream(sources, ["plannedDate", "rank", "publicId"]);
}

export function earlierPlannedCandidates(db: Reader, workspaceId: WorkspaceId, before: string, limit: number) {
  return earlierPlannedStream(db, workspaceId, before).take(limit);
}

async function earlierAnchorId(db: Reader, workspaceId: WorkspaceId, key: unknown) {
  if (typeof key === "string" && key.length) return key; // Original inline cursor.
  if (!Array.isArray(key) || key.length !== 2 || !Number.isFinite(key[0]) ||
      typeof key[1] !== "string" || !/^[a-f0-9]{64}$/.test(key[1])) invalidCursor();
  const [created, digest] = key;
  // Restore allocates a fresh creation time. The public ID and creation time
  // survive edits, including moves into done or archived between page reads.
  const statuses = [...activeTaskStatuses, "done", "archived"] as const;
  const matches = await Promise.all(statuses.map(status => db.query("tasks").withIndex("by_workspace_status", q =>
    q.eq("workspaceId", workspaceId).eq("status", status).eq("_creationTime", created)).take(2)));
  for (const row of matches.flat()) {
    if (await sha256(new TextEncoder().encode(row.publicId)) === digest) return row.publicId;
  }
  return invalidCursor();
}

export async function readEarlierPlannedPage(db: Reader, workspaceId: WorkspaceId, before: string, limit: number,
  workspaceKey: string, cursor?: string | null) {
  if (!isCalendarDate(before)) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "date" });
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new ConvexError({ code: "INVALID_ARGUMENT", field: "limit" });
  let ordered = earlierPlannedStream(db, workspaceId, before);
  if (cursor != null) {
    const anchor = decodeCursor(cursor, MAX_BACKUP_BYTES + JSON.stringify(workspaceKey).length + 100);
    if (!Array.isArray(anchor) || anchor.length !== 6 || anchor[0] !== "earlier-v1" || anchor[1] !== workspaceKey ||
        anchor[2] !== before || typeof anchor[3] !== "string" || !isCalendarDate(anchor[3]) || anchor[3] >= before ||
        !Number.isFinite(anchor[4])) invalidCursor();
    const publicId = await earlierAnchorId(db, workspaceId, anchor[5]);
    ordered = ordered.narrow({ lowerBound: [anchor[3], anchor[4], publicId], lowerBoundInclusive: false,
      upperBound: [], upperBoundInclusive: true });
  }
  const rows = await ordered.take(limit + 1);
  if (rows.length <= limit) return { items: rows, nextCursor: null };
  const items = rows.slice(0, limit);
  const last = items[limit - 1];
  // Leave room for UTF-8 and the cursor's second JSON escaping inside a request.
  const idKey = last.publicId.length <= 2048 ? last.publicId
    : [last._creationTime, await sha256(new TextEncoder().encode(last.publicId))];
  return { items, nextCursor: JSON.stringify(["earlier-v1", workspaceKey, before, last.plannedDate, last.rank, idKey]) };
}

export async function plannedCandidates(db: Reader, workspaceId: WorkspaceId, status: Task["status"],
  plannedDate: string | undefined, size: number) {
  const head = await db.query("tasks").withIndex("by_workspace_status_planned_rank", q =>
    q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", plannedDate)).take(size + 1);
  if (head.length <= size) {
    // The index already orders equal-priority rows by rank and public ID.
    return head.sort((a, b) => taskPriorities.indexOf(a.priority) - taskPriorities.indexOf(b.priority));
  }

  const rows: Task[] = [];
  for (const priority of taskPriorities) {
    const remaining = size - rows.length;
    const known = head.filter(task => task.priority === priority);
    // The rank prefix already contains this tier's earliest ranks and IDs.
    if (known.length >= remaining) {
      rows.push(...known.slice(0, remaining));
      break;
    }
    rows.push(...await db.query("tasks").withIndex("by_workspace_status_planned_priority_rank", q =>
      q.eq("workspaceId", workspaceId).eq("status", status).eq("plannedDate", plannedDate)
        .eq("priority", priority)).take(remaining));
    if (rows.length === size) break;
  }
  return rows;
}

export type TaskFilter =
  | { kind: "status" | "rankedStatus" | "backlog"; status: Task["status"] }
  | { kind: "planned" | "deadlineDate"; from: string; until: string }
  | { kind: "deadlineInstant"; from: number; until: number }
  | { kind: "project"; projectId: GenericId<"projects"> };

// Callers supply the workspace after authorization. These helpers register no public functions.
export function taskByPublicId(db: Reader, workspaceId: WorkspaceId, publicId: string) {
  return db.query("tasks").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)
  ).unique();
}

function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + "T00:00:00.000Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

// [from, until) lets adjacent days or windows share a boundary without repeating rows.
export function listTasks(db: Reader, workspaceId: WorkspaceId, filter: TaskFilter,
  page: Page) {
  const options = boundedPage(page);
  if (filter.kind === "planned" || filter.kind === "deadlineDate") {
    if (!isCalendarDate(filter.from) || !isCalendarDate(filter.until) || filter.from >= filter.until) {
      throw new RangeError("Expected an increasing pair of YYYY-MM-DD calendar dates");
    }
  }
  const tasks = db.query("tasks");
  switch (filter.kind) {
    case "status":
      return tasks.withIndex("by_workspace_status", q =>
        q.eq("workspaceId", workspaceId).eq("status", filter.status)
      ).paginate(options);
    case "rankedStatus":
      return tasks.withIndex("by_workspace_status_rank", q =>
        q.eq("workspaceId", workspaceId).eq("status", filter.status)
      ).paginate(options);
    case "backlog":
      // Ranked like rankedStatus, without the tasks that track a discovered pull request.
      return tasks.withIndex("by_workspace_status_backlog_rank", q =>
        q.eq("workspaceId", workspaceId).eq("status", filter.status).eq("tracksPullRequest", undefined)
      ).paginate(options);
    case "planned":
      return tasks.withIndex("by_workspace_planned_date", q =>
        q.eq("workspaceId", workspaceId).gte("plannedDate", filter.from).lt("plannedDate", filter.until)
      ).paginate(options);
    case "deadlineDate":
      return tasks.withIndex("by_workspace_deadline_date", q =>
        q.eq("workspaceId", workspaceId).gte("deadline.date", filter.from).lt("deadline.date", filter.until)
      ).paginate(options);
    case "deadlineInstant":
      if (!Number.isSafeInteger(filter.from) || !Number.isSafeInteger(filter.until) || filter.from >= filter.until) {
        throw new RangeError("Expected an increasing pair of UTC millisecond timestamps");
      }
      return tasks.withIndex("by_workspace_deadline_at", q =>
        q.eq("workspaceId", workspaceId).gte("deadline.at", filter.from).lt("deadline.at", filter.until)
      ).paginate(options);
    case "project":
      return tasks.withIndex("by_workspace_project_rank", q =>
        q.eq("workspaceId", workspaceId).eq("projectId", filter.projectId)
      ).paginate(options);
    default:
      throw new RangeError("Unknown task filter");
  }
}
