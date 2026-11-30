import type { DatabaseReader, DatabaseWriter } from "../_generated/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { overlapFields } from "./calendarOverlap";
import { isValidInstant } from "./calendarTime";
import { focusIndexWriteBudget, updateFocusMemberships } from "./planFocus";
import { canReadLinearMirror } from "./connectionPolicy";
import { classifyProjectArea } from "./values";
import { backupError, byteLength, creationOrderedCollections, MAX_BACKUP_RECORDS, type BackupPayload } from "./backupFormat";
import { compareIds } from "./calendarStore";
import { githubPrKey } from "./githubPullRequest";

type Table = Exclude<keyof BackupPayload, "workspaceName">;

function portableFields<Row extends { _id: string; _creationTime: number; workspaceId: string }>({
  _id, _creationTime, workspaceId, ...fields
}: Row) {
  return fields;
}

function publicIds<T extends Table>(rows: readonly { _id: Id<T>; publicId: string }[]) {
  return new Map(rows.map(row => [row._id, row.publicId]));
}

function resolve<K extends string, V>(ids: ReadonlyMap<K, V>, id: K): V {
  const value = ids.get(id);
  if (value === undefined) backupError("BACKUP_RELATIONSHIP");
  return value;
}

function optional<K extends string, V>(ids: ReadonlyMap<K, V>, id: K | undefined) {
  return id === undefined ? undefined : resolve(ids, id);
}

function mapSource<CaptureId extends string, MappedId>(source: {
  kind: "capture"; captureId: CaptureId;
} | { kind: "manual" } | { kind: "legacy"; source: string; externalId?: string } |
  { kind: "integration"; connectionId: Id<"integrationConnections"> } |
  { kind: "agent"; credentialId: Id<"agentCredentials"> } | undefined,
ids: ReadonlyMap<CaptureId, MappedId>) {
  switch (source?.kind) {
    case "capture": return { kind: source.kind, captureId: resolve(ids, source.captureId) };
    case "manual":
    case "legacy": return source;
    default: return undefined;
  }
}

export async function readBackup(db: DatabaseReader, workspace: Doc<"workspaces">): Promise<BackupPayload> {
  const workspaceId = workspace._id;
  let recordsRead = 0;
  let bytesRead = 0;
  function countBytes(row: object) {
    bytesRead += byteLength(JSON.stringify(row));
    if (bytesRead > 2 * 1024 * 1024) backupError("BACKUP_LIMIT");
  }
  async function read<Row extends object>(query: AsyncIterable<Row>, limit = MAX_BACKUP_RECORDS) {
    const rows: Row[] = [];
    for await (const row of query) {
      if (++recordsRead > MAX_BACKUP_RECORDS) backupError("BACKUP_LIMIT");
      if (rows.length === limit) backupError("BACKUP_INVALID");
      // Bound raw reads as well as the final archive. A large excluded subtree
      // (such as a connected import filter) can otherwise exhaust a query.
      countBytes(row);
      rows.push(row);
    }
    return rows;
  }

  const records = {
    projects: await read(db.query("projects").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    lanes: await read(db.query("lanes").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    tasks: await read(db.query("tasks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    captures: await read(db.query("captures").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    dayPlans: await read(db.query("dayPlans").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    taskSteps: await read(db.query("taskSteps").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    dayNotes: await read(db.query("dayNotes").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    reminders: await read(db.query("reminders").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    timeBlocks: await read(db.query("timeBlocks").withIndex("by_workspace_public_id", q => q.eq("workspaceId", workspaceId))),
    externalLinks: await read(db.query("externalLinks").withIndex("by_workspace_removed_task", q =>
      q.eq("workspaceId", workspaceId).eq("removedAt", undefined))),
    preferences: await read(db.query("preferences").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", workspaceId).eq("userId", workspace.ownerId)), 1),
  };
  // Restore inserts in archive order, recreating Convex's final index tie-break without exporting system fields.
  for (const [table, rows] of Object.entries(records)) {
    if (creationOrderedCollections.has(table)) {
      rows.sort((a, b) => a._creationTime - b._creationTime || compareIds(a._id, b._id));
    } else {
      rows.sort((a, b) => compareIds(a.publicId, b.publicId));
    }
  }
  const { projects, lanes, tasks, captures, dayPlans, taskSteps, dayNotes, reminders, timeBlocks, externalLinks, preferences } = records;

  const projectIds = publicIds(projects);
  const laneIds = publicIds(lanes);
  const taskIds = publicIds(tasks);
  const captureIds = publicIds(captures);
  const planIds = publicIds(dayPlans);

  const visibleSources = new Map<Id<"integrationConnections">, boolean>();
  const portableLinks: BackupPayload["externalLinks"] = [];
  for (const link of externalLinks) {
    const { connectionId, taskId, provider, publicId, createdAt, updatedAt, revision, externalObjectId, canonicalUrl, label } = link;
    let visible = true;
    if (provider === "linear" && link.relationship === "managed_mirror") {
      if (connectionId && !visibleSources.has(connectionId)) {
        const source = await db.get("integrationConnections", connectionId);
        if (source) countBytes(source);
        visibleSources.set(connectionId, await canReadLinearMirror(db, source, workspaceId, workspace.ownerId, countBytes));
      }
      visible = !!connectionId && visibleSources.get(connectionId) === true;
    }
    portableLinks.push({ taskId: resolve(taskIds, taskId), provider, publicId, createdAt, updatedAt, revision,
      relationship: "reference", ...(visible ? { externalObjectId, canonicalUrl, label } : {}) });
  }

  return {
    workspaceName: workspace.name,
    projects: projects.map(row => {
      const { board, areaBucket, ...fields } = portableFields(row);
      return { ...fields, board: board && { laneIds: board.laneIds.map(id => resolve(laneIds, id)) } };
    }),
    lanes: lanes.map(row => {
      const { projectId, ...fields } = portableFields(row);
      return { ...fields, projectId: optional(projectIds, projectId) };
    }),
    tasks: tasks.map(row => {
      const { projectId, laneId, source, ...fields } = portableFields(row);
      return { ...fields, projectId: optional(projectIds, projectId), laneId: optional(laneIds, laneId),
        source: mapSource(source, captureIds) };
    }),
    taskSteps: taskSteps.map(row => {
      const { taskId, ...fields } = portableFields(row);
      return { ...fields, taskId: resolve(taskIds, taskId) };
    }),
    captures: captures.map(row => {
      const { promotedTaskId, source, ...fields } = portableFields(row);
      return { ...fields, promotedTaskId: optional(taskIds, promotedTaskId), source: mapSource(source, captureIds) };
    }),
    dayNotes: dayNotes.map(row => {
      const { source, ...fields } = portableFields(row);
      return { ...fields, source: mapSource(source, captureIds) };
    }),
    reminders: reminders.map(row => {
      const { taskId, source, ...fields } = portableFields(row);
      return { ...fields, taskId: optional(taskIds, taskId), source: mapSource(source, captureIds) };
    }),
    dayPlans: dayPlans.map(({ focusIndexed, focusIndexCount, ...row }) => {
      const { focusTaskIds, ...fields } = portableFields(row);
      return { ...fields, focusTaskIds: focusTaskIds.map(id => resolve(taskIds, id)) };
    }),
    timeBlocks: timeBlocks.map(({ overlapPivot, ...row }) => {
      const { planId, title, ...fields } = portableFields(row);
      if ("taskId" in row) return { ...fields, taskId: resolve(taskIds, row.taskId), title,
        planId: optional(planIds, planId) };
      return { ...fields, title: row.title, planId: optional(planIds, planId) };
    }),
    externalLinks: portableLinks,
    preferences: preferences.map(row => {
      const { userId, importFilters, ...fields } = portableFields(row);
      return { ...fields, importFilters: importFilters.flatMap(({ connectionId, ...filter }) =>
        connectionId === undefined ? [filter] : []) };
    }),
  };
}

export async function writeBackup(db: DatabaseWriter, userId: Id<"users">, payload: BackupPayload) {
  // Older workspaces can still export their original values for reconciliation.
  for (const [collection, rows] of Object.entries(payload)) {
    if (typeof rows === "string") continue;
    for (const [index, row] of rows.entries()) {
      const invalidTime = (field: string) => new ConvexError({ code: "BACKUP_TIME_RANGE", collection, index, field });
      for (const [field, value] of Object.entries(row)) {
        if ((field.endsWith("At") || field === "snoozeUntil") && typeof value === "number" && !isValidInstant(value)) {
          throw invalidTime(field);
        }
      }
      if ("deadline" in row && row.deadline?.kind === "instant" && !isValidInstant(row.deadline.at)) {
        throw invalidTime("deadline.at");
      }
    }
  }
  // Keep historical conflicts exportable. A new copy must support lookup by date.
  for (const collection of ["dayPlans", "dayNotes"] as const) {
    const dates = new Set<string>();
    for (const { localDate } of payload[collection]) {
      if (dates.has(localDate)) throw new ConvexError({ code: "BACKUP_DATE_CONFLICT", collection, localDate });
      dates.add(localDate);
    }
  }
  try {
    return await restoreRecords(db, userId, payload);
  } catch (error) {
    // A portable archive can fit the aggregate limit while one remapped document exceeds Convex's limit.
    if (error instanceof Error && /^Value is too large \(.+ > maximum size 1 MiB\)/.test(error.message)) {
      backupError("BACKUP_LIMIT");
    }
    throw error;
  }
}

async function restoreRecords(db: DatabaseWriter, userId: Id<"users">, payload: BackupPayload) {
  const now = Date.now();
  const workspacePublicId = crypto.randomUUID();
  const version = { revision: 1, createdAt: now, updatedAt: now };
  const workspaceId = await db.insert("workspaces", {
    ownerId: userId, name: payload.workspaceName, publicId: workspacePublicId, ...version,
  });
  await db.insert("memberships", { workspaceId, userId, role: "owner", publicId: crypto.randomUUID(), ...version });

  const projects = new Map<string, Id<"projects">>();
  for (const { board, ...fields } of payload.projects) {
    projects.set(fields.publicId, await db.insert("projects", { workspaceId, ...fields, areaBucket: classifyProjectArea(fields.area) }));
  }
  const lanes = new Map<string, Id<"lanes">>();
  for (const { projectId, ...fields } of payload.lanes) {
    lanes.set(fields.publicId, await db.insert("lanes", { workspaceId, ...fields, projectId: optional(projects, projectId) }));
  }
  for (const { publicId, board } of payload.projects) {
    if (board) await db.patch("projects", resolve(projects, publicId), { board: { laneIds: board.laneIds.map(id => resolve(lanes, id)) } });
  }

  const captures = new Map<string, Id<"captures">>();
  for (const { promotedTaskId, source, ...fields } of payload.captures) {
    captures.set(fields.publicId, await db.insert("captures", { workspaceId, ...fields }));
  }
  const tasks = new Map<string, Id<"tasks">>();
  for (const { projectId, laneId, source, ...fields } of payload.tasks) {
    tasks.set(fields.publicId, await db.insert("tasks", { workspaceId, ...fields,
      projectId: optional(projects, projectId), laneId: optional(lanes, laneId), source: mapSource(source, captures) }));
  }
  for (const { publicId, promotedTaskId, source } of payload.captures) {
    if (promotedTaskId !== undefined || source !== undefined) {
      await db.patch("captures", resolve(captures, publicId), { promotedTaskId: optional(tasks, promotedTaskId), source: mapSource(source, captures) });
    }
  }

  for (const { taskId, ...fields } of payload.taskSteps) {
    await db.insert("taskSteps", { workspaceId, ...fields, taskId: resolve(tasks, taskId) });
  }
  for (const { source, ...fields } of payload.dayNotes) {
    await db.insert("dayNotes", { workspaceId, ...fields, source: mapSource(source, captures) });
  }
  for (const { taskId, source, ...fields } of payload.reminders) {
    await db.insert("reminders", { workspaceId, ...fields, taskId: optional(tasks, taskId), source: mapSource(source, captures) });
  }

  const plans = new Map<string, Id<"dayPlans">>();
  let remainingFocusWrites = focusIndexWriteBudget;
  for (const { focusTaskIds, ...fields } of payload.dayPlans) {
    const restoredIds = focusTaskIds.map(id => resolve(tasks, id));
    const members = fields.publishedAt === undefined ? [] : [...new Set(restoredIds)];
    const indexNow = members.length <= remainingFocusWrites;
    const id = await db.insert("dayPlans", { workspaceId, ...fields, focusTaskIds: restoredIds,
      focusIndexed: indexNow ? true : undefined });
    plans.set(fields.publicId, id);
    if (indexNow) {
      await updateFocusMemberships(db, { workspaceId, _id: id, localDate: fields.localDate }, [], members);
      remainingFocusWrites -= members.length;
    }
  }
  for (const { planId, ...fields } of payload.timeBlocks) {
    const block = { ...fields, ...overlapFields(fields), workspaceId, planId: optional(plans, planId) };
    if ("taskId" in fields) await db.insert("timeBlocks", { ...block, taskId: resolve(tasks, fields.taskId) });
    else await db.insert("timeBlocks", { ...block, title: fields.title });
  }
  for (const { taskId, ...fields } of payload.externalLinks) {
    const url = fields.canonicalUrl;
    const key = fields.provider === "url" && url && URL.canParse(url) ? githubPrKey(new URL(url)) : undefined;
    await db.insert("externalLinks", { workspaceId, ...fields, taskId: resolve(tasks, taskId), githubPrKey: key });
  }
  for (const fields of payload.preferences) await db.insert("preferences", { workspaceId, userId, ...fields });
  return { workspaceId, workspacePublicId };
}
