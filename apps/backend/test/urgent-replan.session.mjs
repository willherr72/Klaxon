import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("owner approval moves a routine block to make room for an urgent MCP placement before its deadline", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const credentials = { username: "urgent-replan-" + randomUUID(), password: randomBytes(24).toString("base64url") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
    const owner = new ConvexHttpClient(url, { logger: false });
    const session = await owner.mutation("auth:signInWithUsernamePassword", credentials);
    assert.equal(session.status, "complete");
    owner.setAuth(session.tokens.accessToken);
    try {
      const { _id: workspaceId } = await owner.mutation("workspaces:ensurePersonal", {});
      const write = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
      const date = new Date(Date.now() + 86_400_000);
      const localDate = date.toISOString().slice(0, 10);
      const start = Date.parse(localDate + "T09:00:00Z");
      const hour = 3_600_000;
      const deadline = { kind: "instant", at: start + hour };
      const weekday = (date.getUTCDay() + 6) % 7;
      await write("planning:updatePreferences", { expectedRevision: 0, preferences: {
        timezone: "UTC", workHours: [{ weekday, startMinute: 540, endMinute: 660 }], breaks: [],
        bufferMinutes: 0, discretionaryMinutes: 0, lockManuallyMovedBlocks: true,
      } });
      const autonomy = await owner.query("autonomy:get", { workspaceId });
      await write("autonomy:update", { expectedRevision: autonomy.revision, policy: { planApplication: "review", schedule: [],
        scope: { kind: "all" }, excludedTaskPublicIds: [], excludedProjectPublicIds: [] } });
      const routine = randomUUID();
      const urgent = randomUUID();
      const createTask = fields => write("tasks:apply", { command: { kind: "task.create", estimateMinutes: 60,
        plannedDate: localDate, status: "ready", ...fields } });
      await createTask({ publicId: routine, title: "Sort tomorrow’s supplies", priority: "low" });
      const initial = await write("planning:preview", { localDate, taskPublicIds: [routine], expectedDayPlanRevision: null });
      await write("planning:apply", { publicId: initial.publicId, expectedRevision: initial.revision });
      await createTask({ publicId: urgent, title: "Approve morning dispatch", priority: "urgent", deadline });
      const list = async () => (await owner.query("calendar:list", { workspaceId, localDate, view: "day" })).blocks;
      const original = await list();
      assert.equal(original.length, 1);
      assert.partialDeepStrictEqual(original[0], { taskPublicId: routine, startAt: start, endAt: start + hour,
        locked: false, origin: "automation" });
      const routineBlock = original[0].publicId;
      const bearer = "klx_" + randomBytes(32).toString("hex");
      const grant = await owner.mutation("agentCredentials:issue", { workspaceId, label: "Synthetic schedule reviewer",
        scopes: ["planning:read", "planning:preview"], expiresAt: Date.now() + 3_600_000,
        tokenHash: createHash("sha256").update(bearer).digest("hex") });
      const agent = new Client({ name: "urgent-replan", version: "1.0" }, { versionNegotiation: { mode: "legacy" } });
      try {
        await agent.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), { authProvider: { token: async () => bearer } }));
        const call = async (name, args) => {
          const response = await agent.callTool({ name, arguments: args });
          assert.ok(!response.isError, response.structuredContent?.error?.code);
          return response.structuredContent;
        };
        const context = () => call("get_planning_context", { date: localDate, timezone: "UTC" });
        const before = await context();
        assert.deepEqual(before.tasks.items.map(task => task.publicId).sort(), [routine, urgent].sort());
        assert.partialDeepStrictEqual(before.blocks.items, [{ taskPublicId: routine, publicId: routineBlock, planOwned: true }]);
        const proposal = await call("preview_plan", { localDate, taskPublicIds: before.tasks.items.map(task => task.publicId),
          expectedDayPlanRevision: before.dayPlan.revision, operationId: randomUUID(), reason: "Meet the morning dispatch deadline" });
        assert.deepEqual(await list(), original, "a proposal must leave the owner’s calendar unchanged");
        assert.deepEqual(proposal.unscheduled, [], "both tasks fit inside the reviewed work hours");
        assert.equal(proposal.placements.length, 2);
        assert.partialDeepStrictEqual(proposal.placements.find(p => p.taskPublicId === urgent),
          { action: "add", startAt: start, endAt: deadline.at });
        assert.partialDeepStrictEqual(proposal.placements.find(p => p.taskPublicId === routine),
          { action: "move", blockPublicId: routineBlock, previousStartAt: start, previousEndAt: deadline.at,
            startAt: deadline.at, endAt: start + 2 * hour });
        await write("agentPlans:approve", { publicId: proposal.publicId, expectedRevision: proposal.revision });
        const after = await context();
        assert.equal(after.dayPlan.revision, before.dayPlan.revision + 1);
        assert.equal(after.blocks.items.length, 2);
        assert.partialDeepStrictEqual(after.blocks.items.find(b => b.taskPublicId === urgent), { startAt: start, endAt: deadline.at });
        assert.partialDeepStrictEqual(after.blocks.items.find(b => b.taskPublicId === routine), { publicId: routineBlock,
          startAt: deadline.at, endAt: start + 2 * hour, revision: original[0].revision + 1 });
        assert.deepEqual(after.tasks.items.find(task => task.publicId === urgent).deadline, deadline);
      } finally {
        await agent.close();
        await owner.mutation("agentCredentials:revoke", { workspaceId, publicId: grant.publicId });
      }
    } finally {
      await owner.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
    }
  }, 3786);
});
