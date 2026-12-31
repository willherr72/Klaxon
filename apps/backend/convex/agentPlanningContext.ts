import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import { earlierPlannedArgs, getAgentPlanningContext, planningContextArgs } from "./model/agentPlanningContext";
import { readEarlierPlannedPage } from "./model/reads";
import { requirePlanningOwner } from "./model/agentOperations";
import { readNextUp } from "./model/nextUp";

export const nextUp = internalQuery({
  args: { ...agentAuthArgs, workspacePublicId: v.string() },
  handler: async ({ db }, auth) => {
    const grant = await authorizeAgent(db, auth, "planning:read");
    requirePlanningOwner(grant);
    return { workspacePublicId: grant.workspace.publicId, ...await readNextUp(db, grant.workspaceId, { ownerId: grant.userId, sessionLinks: false }) };
  },
});

export const get = internalQuery({
  args: { ...agentAuthArgs, workspacePublicId: v.string(), ...planningContextArgs.fields },
  handler: async ({ db }, { date, timezone, ...auth }) => {
    const grant = await authorizeAgent(db, auth, "planning:read");
    return getAgentPlanningContext(db, grant, { date, timezone });
  },
});

export const earlierTasks = internalQuery({
  args: { ...agentAuthArgs, workspacePublicId: v.string(), ...earlierPlannedArgs.fields },
  handler: async ({ db }, { beforeDate, limit = 25, cursor, ...auth }) => {
    const grant = await authorizeAgent(db, auth, "planning:read");
    const { items, nextCursor } = await readEarlierPlannedPage(db, grant.workspaceId, beforeDate,
      limit, grant.workspace.publicId, cursor);
    return { items: items.map(({ publicId, title, plannedDate, status, revision }) =>
      ({ publicId, title, plannedDate, status, revision })), nextCursor };
  },
});
