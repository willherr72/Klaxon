import { v } from "convex/values";
import { internal } from "../convex/_generated/api";
import { internalMutation } from "../convex/_generated/server";

// Registered only on the disposable GitHub fixture. Exercise the saved job without waiting an hour.
export const bringForward = internalMutation({
  args: { connectionId: v.id("integrationConnections"), expectedNextAt: v.number() },
  handler: async (ctx, { connectionId, expectedNextAt }) => {
    const connection = await ctx.db.get("integrationConnections", connectionId);
    if (connection?.provider !== "github" || !["fixture-cadence-installation", "832"].includes(connection.accountId)) {
      throw Error("Expected the synthetic cadence connection");
    }
    const checkpoint = await ctx.db.query("syncCheckpoints").withIndex("by_workspace_connection_stream", q =>
      q.eq("workspaceId", connection.workspaceId).eq("connectionId", connectionId).eq("stream", "github:auto:fixture-org/planner")).unique();
    const cadence = checkpoint?.githubCadence;
    if (!checkpoint || !cadence?.wakeJobId || cadence.intervalHours !== 1 || cadence.nextAt !== expectedNextAt) {
      throw Error("Expected an hourly refresh for the selected repository");
    }
    const pending = await ctx.db.system.get("_scheduled_functions", cadence.wakeJobId);
    if (pending?.state.kind !== "pending" || Math.round(pending.scheduledTime) !== expectedNextAt) {
      throw Error("The saved hourly wake is missing");
    }
    await ctx.scheduler.cancel(cadence.wakeJobId);
    const dueAt = Date.now() + 500;
    const wakeJobId = await ctx.scheduler.runAt(dueAt, internal.connections.wakeGithubCadence, {
      checkpointId: checkpoint._id, cadenceRevision: cadence.revision, dueAt,
    });
    await ctx.db.patch(checkpoint._id, { githubCadence: { ...cadence, nextAt: dueAt, wakeJobId } });
    return dueAt;
  },
});
