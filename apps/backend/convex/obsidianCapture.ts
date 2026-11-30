import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { agentAuthArgs, authorizeAgent } from "./model/agentCredentials";
import { checkAgentTaskChange } from "./model/agentTaskPolicy";
import { portableReceipt } from "./model/agentTasks";
import { obsidianNoteUrl } from "./model/obsidianNote";
import { runOperation } from "./model/operations";
import { linkByPublicId } from "./model/referenceStore";
import { applyTaskDomainCommand } from "./model/taskDomain";

export const obsidianCaptureArgs = v.object({
  publicId: v.string(), operationId: v.string(), title: v.string(), vaultAlias: v.string(), notePath: v.string(),
});

const agentReason = "Captured selected text from Obsidian";

export const create = internalMutation({
  args: { ...agentAuthArgs, workspacePublicId: v.string(), ...obsidianCaptureArgs.fields },
  handler: async ({ db }, { publicId, operationId, title, vaultAlias, notePath, ...auth }) => {
    const { workspace, actor } = await authorizeAgent(db, auth, "tasks:write");
    const result = await runOperation(db, {
      workspace, actor, origin: "api", action: "task.create", operationId, targetPublicId: publicId,
      input: { title, vaultAlias, notePath, reason: agentReason },
    }, async ({ now }) => {
      const canonicalUrl = obsidianNoteUrl(vaultAlias, notePath);
      const workspaceId = workspace._id;
      const change = await applyTaskDomainCommand(db, workspaceId, { kind: "task.create", publicId, title, status: "inbox" });
      if (change.target.kind !== "task") throw new Error("Task creation did not return a task");
      const task = await db.get("tasks", change.target.id);
      if (!task) throw new Error("Created task is unavailable");
      await checkAgentTaskChange(db, null, task, now);
      // The link table has a separate public ID namespace, so the task ID gives the source a stable identity.
      if (await linkByPublicId(db, workspaceId, publicId)) throw new ConvexError({ code: "ALREADY_EXISTS" });
      await db.insert("externalLinks", {
        workspaceId, taskId: task._id, publicId, provider: "obsidian", relationship: "reference",
        canonicalUrl, createdAt: now, updatedAt: now, revision: 1,
      });
      return { ...change, agentReason };
    });
    return portableReceipt(db, result);
  },
});
