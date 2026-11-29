import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { hashAgentToken } from "../convex/model/agentCredentials";
import schema from "../convex/schema";
import { taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const sessionUrl = "t3-thread://v2/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const canonicalUrl = "https://app.t3.codes/threads/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

test("a T3 agent reports status on a linked task once across MCP and v1 under its workspace grant", async () => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agentCredentials.ts": () => import("../convex/agentCredentials"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/agentReferences.ts": () => import("../convex/agentReferences"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/links.ts": () => import("../convex/links"),
  } });
  const publicId = "t3-sample-task";
  const { userId, workspace, taskId } = await t.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, userId);
    const taskId = await db.insert("tasks", taskRecord(workspace._id, publicId));
    return { userId, workspace, taskId };
  });
  const owner = t.withIdentity({ subject: userId });
  const workspaceId = workspace._id;
  const link = { kind: "link.add" as const, publicId: "t3-session", url: sessionUrl, label: "Synthetic T3 session" };
  await owner.mutation(api.links.apply, { workspaceId, taskId, operationId: crypto.randomUUID(), command: link });
  const links = await owner.query(api.links.list, { workspaceId, taskId, paginationOpts: { cursor: null, numItems: 10 } });
  expect(links.page).toMatchObject([{ publicId: link.publicId, provider: "t3", canonicalUrl, relationship: "reference" }]);

  const writer = "klx_" + "1".repeat(64);
  const reader = "klx_" + "2".repeat(64);
  const expiresAt = Date.now() + 3_600_000;
  const grant = await owner.mutation(api.agentCredentials.issue, { workspaceId, label: "T3 reporter", expiresAt,
    scopes: ["tasks:read", "tasks:write"], tokenHash: await hashAgentToken(writer) });
  await owner.mutation(api.agentCredentials.issue, { workspaceId, label: "T3 observer", expiresAt,
    scopes: ["tasks:read"], tokenHash: await hashAgentToken(reader) });
  const credential = await t.run(({ db }) => db.query("agentCredentials").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", workspaceId).eq("publicId", grant.publicId)).unique());
  expect(credential).toBeTruthy();

  const v1 = (route: string, body: object, bearer = writer) => t.fetch("/api/v1/" + route, {
    method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    body: JSON.stringify({ workspacePublicId: workspace.publicId, ...body }),
  });
  const get = await v1("tasks/get", { publicId });
  expect(get.status).toBe(200);
  const task = await get.json();
  expect(task).toMatchObject({ publicId, status: "ready", revision: 1 });
  const report = { publicId, expectedRevision: task.revision, operationId: crypto.randomUUID(),
    reason: "Synthetic T3 session started work", patch: { status: "in_progress" } };
  const forbidden = await v1("tasks/update", report, reader);
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toEqual({ error: { code: "FORBIDDEN" } });
  const agentLink = await v1("links/create", { url: sessionUrl, publicId: "agent-session", taskPublicId: publicId,
    expectedRevision: task.revision, reason: report.reason, operationId: crypto.randomUUID() });
  expect(agentLink.status).toBe(400);
  expect(await agentLink.json()).toEqual({ error: { code: "INVALID_ARGUMENT" } });

  const update = await t.fetch("/mcp", { method: "POST", headers: {
    authorization: "Bearer " + writer, accept: "application/json, text/event-stream",
    "content-type": "application/json", "mcp-protocol-version": "2025-11-25",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "update_task", arguments: report } }) });
  expect(update.status).toBe(200);
  const { result } = update.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse((await update.text()).split("\n").find(line => line.startsWith("data: "))!.slice(6))
    : await update.json();
  expect(result.isError).toBe(false);
  const receipt = result.structuredContent;
  expect(receipt).toEqual({ publicId, workspacePublicId: workspace.publicId, revision: 2,
    activityEventPublicId: expect.any(String) });

  const retry = await v1("tasks/update", report);
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(receipt);
  const stale = await v1("tasks/update", { ...report, operationId: crypto.randomUUID(), patch: { status: "done" } });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: { code: "REVISION_CONFLICT", currentRevision: 2 } });
  await owner.mutation(api.agentCredentials.revoke, { workspaceId, publicId: grant.publicId });
  const revoked = await v1("tasks/update", report);
  expect(revoked.status).toBe(401);
  expect(await revoked.json()).toEqual({ error: { code: "AGENT_UNAUTHORIZED" } });

  const current = await v1("tasks/get", { publicId }, reader);
  expect(current.status).toBe(200);
  expect(await current.json()).toMatchObject({ publicId, status: "in_progress", revision: 2 });
  const activity = await t.run(({ db }) => db.query("activityEvents").collect());
  expect(activity.filter(event => event.actor.kind === "agent")).toMatchObject([{
    publicId: receipt.activityEventPublicId, target: { kind: "task", id: taskId }, operationId: report.operationId,
    actor: { kind: "agent", credentialId: credential!._id }, action: "task.update", origin: "mcp",
    beforeRevision: 1, afterRevision: 2, reason: report.reason, outcome: "applied",
  }]);
});
