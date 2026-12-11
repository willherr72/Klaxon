import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { authorize, requireSessionUser } from "./model/access";
import { preferenceRow, visiblePreferences } from "./model/calendarStore";
import { validGrantedScopes } from "./model/connectionPolicy";
import { inactiveIssueAction } from "./model/integrations";
import { stopLinearCadences } from "./model/linearRefresh";
import { requireExpectedRevision, runOperation } from "./model/operations";
import { checkPublicId } from "./model/taskDomain";

const target = { workspaceId: v.id("workspaces"), publicId: v.string() };

async function ownedLinear(ctx: QueryCtx, workspaceId: Id<"workspaces">, publicId: string) {
  const userId = requireSessionUser(await getAuthUserId(ctx));
  const { workspace } = await authorize(ctx.db, workspaceId, userId, "manage");
  checkPublicId(publicId);
  const connection = await ctx.db.query("integrationConnections").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", publicId)).unique();
  if (!connection || connection.userId !== userId || connection.provider !== "linear" ||
      (connection.state !== "active" && connection.state !== "paused") ||
      !validGrantedScopes("linear", connection.requestedScopes, connection.grantedScopes)) {
    throw new ConvexError("CONNECTION_UNAVAILABLE");
  }
  const secret = await ctx.db.query("integrationSecrets").withIndex("by_connection", q => q.eq("connectionId", connection._id)).unique();
  if (!secret || secret._id !== connection.secretRef) throw new ConvexError("CONNECTION_UNAVAILABLE");
  return { connection, workspace, userId };
}

export const get = query({
  args: target,
  handler: async (ctx, { workspaceId, publicId }) => {
    const { connection, userId } = await ownedLinear(ctx, workspaceId, publicId);
    const preferences = await preferenceRow(ctx.db, workspaceId, userId);
    const filters = preferences?.importFilters.filter(row => row.provider === "linear") ?? [];
    const scoped = filters.filter(row => row.connectionId === connection._id);
    const consentedTeamIds = [...connection.scopeIds].sort();
    // An older preference row may have several filters, all of which the importer enforces.
    const selectedTeamIds = scoped.some(row => row.scopeIds !== undefined)
      ? consentedTeamIds.filter(id => scoped.every(row => row.scopeIds === undefined || row.scopeIds.includes(id))) : null;
    const excludedIssueIds = [...new Set(scoped.flatMap(row => row.excludedObjectIds ?? []))].sort();
    // Names for consented teams only; absent when none are known, and the editor falls back to IDs.
    const known = consentedTeamIds.filter(id => connection.linearTeamNames?.[id] !== undefined);
    const teamNames = known.length ? Object.fromEntries(known.map(id => [id, connection.linearTeamNames![id]])) : undefined;
    return { publicId, revision: connection.revision, consentedTeamIds, selectedTeamIds, excludedIssueIds,
      ...(teamNames && { teamNames }),
      inactiveIssueAction: connection.inactiveIssueAction ?? "keep",
      globalFiltersApplied: filters.some(row => row.connectionId === undefined) };
  },
});

function checkedIds(values: string[], limit: number) {
  if (values.length > limit || new Set(values).size !== values.length ||
      values.some(value => !/^[A-Za-z0-9._:@/+~=-]{1,512}$/u.test(value))) {
    throw new ConvexError("INVALID_CONNECTION_FILTER");
  }
  return [...values].sort();
}

export const update = mutation({
  args: { ...target, operationId: v.string(), expectedRevision: v.number(),
    selectedTeamIds: v.union(v.array(v.string()), v.null()), excludedIssueIds: v.array(v.string()),
    inactiveIssueAction: v.optional(inactiveIssueAction) },
  handler: async (ctx, { workspaceId, publicId, operationId, expectedRevision, selectedTeamIds, excludedIssueIds, inactiveIssueAction }) => {
    const { connection, workspace, userId } = await ownedLinear(ctx, workspaceId, publicId);
    const scopeIds = selectedTeamIds === null ? undefined : checkedIds(selectedTeamIds, 64);
    const excludedObjectIds = checkedIds(excludedIssueIds, 128);
    if (scopeIds?.some(id => !connection.scopeIds.includes(id))) throw new ConvexError("INVALID_CONNECTION_FILTER");
    return runOperation(ctx.db, { workspace, actor: { kind: "user", userId }, origin: "app", action: "connection.updateFilters",
      targetPublicId: publicId, operationId, expectedRevision,
      input: { selectedTeamIds: scopeIds ?? null, excludedIssueIds: excludedObjectIds, inactiveIssueAction },
    }, async ({ db, now }) => {
      requireExpectedRevision(expectedRevision, connection.revision);
      await stopLinearCadences(ctx, connection);
      const preferences = await preferenceRow(db, workspaceId, userId);
      const importFilters = preferences?.importFilters.filter(row => row.provider !== "linear" || row.connectionId !== connection._id) ?? [];
      if (scopeIds !== undefined || excludedObjectIds.length) {
        importFilters.push({ provider: "linear", connectionId: connection._id, scopeIds, excludedObjectIds });
      }
      if (preferences) {
        await db.patch(preferences._id, { importFilters, revision: preferences.revision + 1, updatedAt: now });
      } else if (importFilters.length) {
        const { timezone, workHours, breaks, bufferMinutes, discretionaryMinutes, lockManuallyMovedBlocks } = visiblePreferences(null);
        await db.insert("preferences", { workspaceId, userId, publicId: crypto.randomUUID(), createdAt: now, updatedAt: now,
          revision: 1, importFilters, timezone, workHours, breaks, bufferMinutes,
          notificationSettings: { enabled: false, native: false, webPush: false },
          autonomyPolicy: { planApplication: "automatic", discretionaryMinutes, lockManuallyMovedBlocks } });
      }
      const revision = expectedRevision + 1;
      await db.patch(connection._id, { revision, updatedAt: now, inactiveIssueAction: inactiveIssueAction ?? connection.inactiveIssueAction });
      return { target: { kind: "connection", id: connection._id }, targetPublicId: publicId, beforeRevision: expectedRevision, revision };
    });
  },
});
