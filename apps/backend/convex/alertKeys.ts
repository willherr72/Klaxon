import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalQuery, mutation } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { alertKeyRow, alertPlan, issueAlertKey } from "./model/alertKeys";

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

export const plan = internalQuery({
  args: { keyHash: v.string(), now: v.number() },
  handler: async (ctx, { keyHash, now }) => {
    const row = await alertKeyRow(ctx.db, keyHash);
    if (!row || row.expiresAt <= now) return null;
    try {
      await authorize(ctx.db, row.workspaceId, row.userId, "read");
    } catch {
      return null;
    }
    return alertPlan(ctx.db, row);
  },
});
