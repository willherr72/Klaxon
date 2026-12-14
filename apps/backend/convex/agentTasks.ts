import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import {
  setAgentProjectWorkstreams, setProjectWorkstreamsArgs, listAgentProjects, listProjectsArgs,
  createAgentTask, createAgentTaskArgs, getAgentTask, getAgentTaskArgs,
  listAgentTasks, listAgentTaskArgs, updateAgentTask, updateAgentTaskArgs,
} from "./model/agentTasks";
import { publicTag, tagList, tagListLimit } from "./model/taskTags";

const credentialArgs = { ...agentAuthArgs, workspacePublicId: v.string() };
const originArg = { origin: v.optional(v.literal("mcp")) };

export const list = internalQuery({
  args: { ...credentialArgs, ...listAgentTaskArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) => {
    const { workspaceId } = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read");
    return listAgentTasks(db, workspaceId, args);
  },
});

export const listProjects = internalQuery({
  args: { ...credentialArgs, ...listProjectsArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) => {
    const { workspaceId } = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read");
    return listAgentProjects(db, workspaceId, args);
  },
});

export const setProjectWorkstreams = internalMutation({
  args: { ...credentialArgs, ...setProjectWorkstreamsArgs.fields, ...originArg },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) => {
    const grant = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:write");
    return setAgentProjectWorkstreams(db, grant, args, origin);
  },
});

export const listTags = internalQuery({
  args: credentialArgs,
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId }) => {
    const { workspaceId } = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read");
    const tags = (await tagList(db, workspaceId)).slice(0, tagListLimit);
    return { tags: tags.map(tag => { const { name, color } = publicTag(tag); return { name, color }; }) };
  },
});

export const get = internalQuery({
  args: { ...credentialArgs, ...getAgentTaskArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) => {
    const { workspaceId } = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read");
    return getAgentTask(db, workspaceId, args);
  },
});

export const create = internalMutation({
  args: { ...credentialArgs, ...createAgentTaskArgs.fields, ...originArg },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) => {
    const grant = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:write");
    return createAgentTask(db, grant, args, origin);
  },
});

export const update = internalMutation({
  args: { ...credentialArgs, ...updateAgentTaskArgs.fields, ...originArg },
  handler: async ({ db, scheduler }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) => {
    const grant = await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:write");
    return updateAgentTask(db, grant, args, origin, scheduler);
  },
});
