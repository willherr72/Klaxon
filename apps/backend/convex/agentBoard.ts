import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import {
  correctAgentDeadline, correctDeadlineArgs, deadlineCorrectionArgs, getAgentBoard, getBoardArgs, previewAgentDeadline,
  setAgentPlannedDate, setPlannedDateArgs,
} from "./model/agentBoard";

const credentialArgs = { ...agentAuthArgs, workspacePublicId: v.string() };
const originArg = { origin: v.optional(v.literal("mcp")) };

export const get = internalQuery({
  args: { ...credentialArgs, ...getBoardArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) =>
    getAgentBoard(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "planning:read"), args),
});

export const setPlannedDate = internalMutation({
  args: { ...credentialArgs, ...setPlannedDateArgs.fields, ...originArg },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) =>
    setAgentPlannedDate(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "planning:apply"), args, origin ?? "api"),
});

export const previewDeadline = internalQuery({
  args: { ...credentialArgs, ...deadlineCorrectionArgs.fields },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, ...args }) =>
    previewAgentDeadline(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:read"), args),
});

export const correctDeadline = internalMutation({
  args: { ...credentialArgs, ...correctDeadlineArgs.fields, ...originArg },
  handler: async ({ db }, { tokenHash, verifiedOAuth, workspacePublicId, origin, ...args }) =>
    correctAgentDeadline(db, await authorizeAgent(db, { tokenHash, verifiedOAuth, workspacePublicId }, "tasks:write"), args, origin ?? "api"),
});
