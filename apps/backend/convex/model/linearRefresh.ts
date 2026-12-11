import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { retryState } from "../integrationSync";
import { importFilters } from "../linearSync";
import { authorize } from "./access";
import { validGrantedScopes } from "./connectionPolicy";
import { createRefreshCheckpoint, nextUsageCheck, prepareCadenceEdit, scheduleCadenceWake, stopCadence, type Cadence } from "./integrationCadenceJobs";
import { requireExpectedRevision } from "./operations";

type Connection = Doc<"integrationConnections">;
type Checkpoint = Doc<"syncCheckpoints">;
type TeamStatus = {
  refreshState: "ready" | "queued" | "deferred" | "exhausted" | "unavailable";
  cadence?: Pick<Cadence, "revision" | "intervalHours" | "nextAt" | "stopReason" | "usageDeferred">;
};
const hour = 3_600_000;

export async function selectedLinearTeams(db: DatabaseReader, connection: Connection) {
  if (connection.provider !== "linear" || connection.state === "disconnected" || !connection.secretRef ||
      connection.scopeIds.length > 64 || !validGrantedScopes("linear", connection.requestedScopes, connection.grantedScopes)) return [];
  const secret = await db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
  if (secret?._id !== connection.secretRef) return [];
  const filters = await importFilters(db, connection);
  return connection.scopeIds.filter(teamId => filters.every(f => !f.scopeIds || f.scopeIds.includes(teamId)));
}

function checkpointFor(db: DatabaseReader, connection: Connection, teamId: string) {
  return db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q => q.eq("workspaceId", connection.workspaceId)
    .eq("connectionId", connection._id).eq("stream", "assigned_issues:" + teamId)).unique();
}

async function teamStatus(db: DatabaseReader, connection: Connection, row: Checkpoint | null, now: number): Promise<TeamStatus> {
  const status: TeamStatus = { refreshState: connection.state === "active" ? retryState(row, now) : "unavailable" };
  const cadence = row?.linearCadence;
  if (cadence) status.cadence = { revision: cadence.revision, intervalHours: 0, ...(cadence.stopReason && { stopReason: cadence.stopReason }) };
  const job = row?.linearRefreshJob;
  if (status.refreshState === "ready" && job && job.connectionRevision === connection.revision && job.checkpointRevision === row?.revision) {
    const task = await db.system.get("_scheduled_functions", job.id);
    if (task?.state.kind === "pending" || task?.state.kind === "inProgress") status.refreshState = "queued";
    else if (job.automatic && cadence?.intervalHours && task?.state.kind !== "success" && status.cadence) {
      status.cadence.stopReason = "read_failed";
      return status;
    }
  }
  if (cadence?.intervalHours && cadence.wakeJobId && cadence.connectionRevision === connection.revision && cadence.ownerId === connection.userId &&
      status.refreshState !== "exhausted" && status.refreshState !== "unavailable") {
    const wake = await db.system.get("_scheduled_functions", cadence.wakeJobId);
    if (wake?.state.kind === "pending" || wake?.state.kind === "inProgress") {
      status.cadence = { revision: cadence.revision, intervalHours: cadence.intervalHours, nextAt: cadence.nextAt,
        ...(cadence.usageDeferred && { usageDeferred: true }) };
    }
  }
  return status;
}

export async function listLinearTeams(db: DatabaseReader, connection: Connection, now: number) {
  const teams = await selectedLinearTeams(db, connection);
  return Promise.all(teams.map(async teamId => {
    const row = await checkpointFor(db, connection, teamId);
    const name = connection.linearTeamNames?.[teamId];
    // No stored name (an older connection, or a team Linear did not list): the caller shows the ID.
    return { teamId, ...(name !== undefined && { name }), checkpointRevision: row?.revision ?? 0, ...await teamStatus(db, connection, row, now),
      hasNextPage: !!row?.cursor, ...(row?.retryAt !== undefined && { retryAt: row.retryAt }),
      ...(row?.lastSuccessAt !== undefined && { lastSuccessAt: row.lastSuccessAt }),
      ...(row?.linearScan?.connectionRevision === connection.revision && row.linearScan.lastCompleteAt !== undefined &&
        { lastCompleteScanAt: row.linearScan.lastCompleteAt }) };
  }));
}

export async function queueLinearRefresh(ctx: MutationCtx, connection: Connection, teamId: string,
  expectedCheckpointRevision: number, now: number): Promise<void> {
  const row = await checkpointFor(ctx.db, connection, teamId);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  const status = await teamStatus(ctx.db, connection, row, now);
  if (row?.linearCadence?.intervalHours && !status.cadence?.intervalHours) {
    await stopCadence(ctx, "linear", row, { fenceRead: false, stopReason: status.cadence?.stopReason });
  }
  if (status.refreshState === "queued") {
    if (row?.linearRefreshJob?.automatic) {
      const { id, connectionRevision, checkpointRevision } = row.linearRefreshJob;
      await ctx.db.patch(row._id, { linearRefreshJob: { id, connectionRevision, checkpointRevision } });
    }
    return;
  }
  if (status.refreshState !== "ready") throw new ConvexError("LINEAR_REFRESH_UNAVAILABLE");
  await enqueuePage(ctx, connection, teamId, row, now);
}

async function enqueuePage(ctx: MutationCtx, connection: Connection, teamId: string, row: Checkpoint | null, now: number, automatic?: true) {
  const expectedCheckpointRevision = row?.revision ?? 0;
  const { workspaceId, _id: connectionId, revision: expectedConnectionRevision } = connection;
  const id = await ctx.scheduler.runAfter(0, internal.linearPoll.pollAssignedIssues, {
    workspaceId, connectionId, teamId, expectedConnectionRevision, expectedCheckpointRevision,
  });
  const linearRefreshJob = { id, connectionRevision: expectedConnectionRevision, checkpointRevision: expectedCheckpointRevision, automatic };
  if (row) {
    await ctx.db.patch(row._id, { linearRefreshJob });
    return row._id;
  }
  return createRefreshCheckpoint(ctx, connection, "assigned_issues:" + teamId, now, { linearRefreshJob });
}

export async function setTeamCadence(ctx: MutationCtx, connection: Connection, teamId: string, expectedCheckpointRevision: number,
  expectedCadenceRevision: number, intervalHours: Cadence["intervalHours"], now: number) {
  const row = await checkpointFor(ctx.db, connection, teamId);
  requireExpectedRevision(expectedCheckpointRevision, row?.revision ?? 0);
  requireExpectedRevision(expectedCadenceRevision, row?.linearCadence?.revision ?? 0);
  if (!intervalHours) {
    if (row) await stopCadence(ctx, "linear", row, { fenceRead: true });
    return;
  }
  const status = await teamStatus(ctx.db, connection, row, now);
  if (status.refreshState === "exhausted" || status.refreshState === "unavailable") throw new ConvexError("LINEAR_REFRESH_UNAVAILABLE");
  if (status.cadence?.intervalHours === intervalHours) return;
  const cadence = { intervalHours, revision: expectedCadenceRevision + 1, ownerId: connection.userId, connectionRevision: connection.revision };
  const heldUntil = await prepareCadenceEdit(ctx, connection, row?.linearCadence, status.cadence, now, row?.retryAt);
  if (heldUntil !== undefined) {
    const id = row?._id ?? await createRefreshCheckpoint(ctx, connection, "assigned_issues:" + teamId, now, {});
    if (row?.linearCadence?.intervalHours && status.cadence?.stopReason === "read_failed") {
      await ctx.db.patch(id, { linearRefreshJob: undefined });
    }
    await scheduleCadenceWake(ctx, "linear", id, { ...cadence, usageDeferred: true }, heldUntil);
    return;
  }
  const enrolling = !status.cadence?.intervalHours;
  const checkpointId = enrolling && status.refreshState === "ready" ? await enqueuePage(ctx, connection, teamId, row, now, true) : row?._id;
  if (!checkpointId) throw new ConvexError("LINEAR_CHECKPOINT_CONFLICT");
  const nextAt = enrolling && status.refreshState === "deferred" ? row!.retryAt! : Math.max(row?.retryAt ?? 0, now + intervalHours * hour);
  await scheduleCadenceWake(ctx, "linear", checkpointId, cadence, nextAt);
}

export async function wakeTeamCadence(ctx: MutationCtx, checkpointId: Id<"syncCheckpoints">, revision: number, dueAt: number) {
  const row = await ctx.db.get("syncCheckpoints", checkpointId);
  const cadence = row?.linearCadence, now = Date.now();
  if (!row || !cadence?.intervalHours || revision !== cadence.revision || dueAt !== cadence.nextAt || now < dueAt) return;
  const connection = await ctx.db.get("integrationConnections", row.connectionId);
  const prefix = "assigned_issues:", teamId = row.stream.slice(prefix.length);
  if (!connection || !row.stream.startsWith(prefix) || connection.workspaceId !== row.workspaceId || connection.userId !== cadence.ownerId ||
      connection.revision !== cadence.connectionRevision || connection.state !== "active" || !(await selectedLinearTeams(ctx.db, connection)).includes(teamId)) {
    await stopCadence(ctx, "linear", row, { fenceRead: true, fromWake: true });
    return;
  }
  try {
    await authorize(ctx.db, row.workspaceId, cadence.ownerId, "manage");
  } catch (error) {
    if (!(error instanceof ConvexError)) throw error;
    await stopCadence(ctx, "linear", row, { fenceRead: true, fromWake: true });
    return;
  }
  const status = await teamStatus(ctx.db, connection, row, now);
  if (!status.cadence?.intervalHours) {
    await stopCadence(ctx, "linear", row, { fenceRead: true, fromWake: true, stopReason: status.cadence?.stopReason });
    return;
  }
  const heldUntil = nextUsageCheck(now, row.retryAt);
  if (heldUntil === undefined && status.refreshState === "ready") await enqueuePage(ctx, connection, teamId, row, now, true);
  await scheduleCadenceWake(ctx, "linear", row._id, { ...cadence, usageDeferred: heldUntil === undefined ? undefined : true },
    heldUntil ?? Math.max(row.retryAt ?? 0, now + cadence.intervalHours * hour));
}

export async function stopLinearCadences(ctx: MutationCtx, connection: Connection) {
  const rows = await Promise.all(connection.scopeIds.slice(0, 64).map(id => checkpointFor(ctx.db, connection, id)));
  for (const row of rows) if (row?.linearCadence?.intervalHours) await stopCadence(ctx, "linear", row, { fenceRead: true });
}
