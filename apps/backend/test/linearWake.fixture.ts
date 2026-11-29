import { v } from "convex/values";
import { internal } from "../convex/_generated/api";
import { internalMutation } from "../convex/_generated/server";

// Copied only into the disposable backend after its real hourly job has been verified.
export const bringForward = internalMutation({
  args: { connectionId: v.id("integrationConnections"), expectedNextAt: v.number() },
  handler: async (ctx, { connectionId, expectedNextAt }) => {
    const connection = await ctx.db.get("integrationConnections", connectionId);
    if (connection?.accountId !== "technician" || connection.provider !== "linear") throw Error("Unexpected fixture connection");
    const row = await ctx.db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
      q.eq("workspaceId", connection.workspaceId).eq("connectionId", connectionId).eq("stream", "assigned_issues:maintenance")).unique();
    const cadence = row?.linearCadence;
    if (!row || !cadence?.wakeJobId || cadence.intervalHours !== 1 || cadence.nextAt !== expectedNextAt ||
        row.cursor !== "fixture-next-page") throw Error("Expected the saved hourly continuation");
    const job = await ctx.db.system.get("_scheduled_functions", cadence.wakeJobId);
    if (job?.state.kind !== "pending") throw Error("Expected a pending hourly wake, observed " + job?.state.kind);
    // The scheduler round-trips the requested millisecond through fractional seconds.
    if (Math.round(job.scheduledTime) !== expectedNextAt) throw Error("Hourly wake is scheduled for a different millisecond");
    await ctx.scheduler.cancel(cadence.wakeJobId);
    const nextAt = Date.now() + 1000;
    const wakeJobId = await ctx.scheduler.runAt(nextAt, internal.connections.wakeLinearCadence, {
      checkpointId: row._id, cadenceRevision: cadence.revision, dueAt: nextAt,
    });
    await ctx.db.patch(row._id, { linearCadence: { ...cadence, nextAt, wakeJobId } });
    return nextAt;
  },
});
