import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { alertKeyRow, alertPlan, briefingWindow, issueAlertKey } from "./model/alertKeys";

/** The path of the phone's background read, on the deployment's HTTP actions site. */
export const alertPlanPath = "/alerts/plan";

/** A planner session on a phone asks for a new key, with where to use it. */
export const issue = mutation({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, { workspaceId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "read");
    const site = process.env.CONVEX_SITE_URL;
    if (!site) return null;
    const key = await issueAlertKey(ctx.db, workspaceId, userId, Date.now());
    return { key, url: site.replace(/\/+$/, "") + alertPlanPath };
  },
});

// A live subscription sees publication immediately. The client renews it at
// the next local midnight, since elapsed time alone does not rerun a query.
export const briefing = query({
  args: { workspaceId: v.id("workspaces"), tick: v.number() },
  handler: async (ctx, { workspaceId }) => {
    const userId = requireSessionUser(await getAuthUserId(ctx));
    await authorize(ctx.db, workspaceId, userId, "read");
    return briefingWindow(ctx.db, workspaceId, userId, Date.now());
  },
});

export const plan = internalQuery({
  args: { keyHash: v.string(), now: v.number(), briefing: v.optional(v.union(v.literal("include"), v.literal("only"))) },
  handler: async (ctx, { keyHash, now, briefing }) => {
    const row = await alertKeyRow(ctx.db, keyHash);
    if (!row || row.expiresAt <= now) return null;
    try {
      await authorize(ctx.db, row.workspaceId, row.userId, "read");
    } catch {
      return null;
    }
    // Older phones reject any unexpected plan fields. Morning checks ask only
    // for readiness and never have to load a list of up to 100 reminders.
    if (!briefing) return alertPlan(ctx.db, row);
    const window = await briefingWindow(ctx.db, row.workspaceId, row.userId, now);
    if (briefing === "only") return { scope: row.userId + "/" + row.workspaceId, briefing: window };
    const plan = await alertPlan(ctx.db, row);
    return plan && { ...plan, briefing: window };
  },
});
