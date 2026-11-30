import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("an owner task edit reaches the plan for its 513th future block and a scoped reader sees the review", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const account = { username: "fanout-" + randomUUID(), password: randomBytes(24).toString("hex") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, account);
    const anonymous = new ConvexHttpClient(url, { logger: false });
    const session = await anonymous.mutation("auth:signInWithUsernamePassword", account);
    assert.equal(session.status, "complete");
    let tokens = session.tokens;
    const owner = new ConvexHttpClient(url, { auth: tokens.accessToken, logger: false });
    let refreshAt = Date.now() + 30_000;
    async function refreshIfDue() {
      if (Date.now() < refreshAt) return;
      const rotated = await anonymous.mutation("auth:refreshSession", { refreshToken: tokens.refreshToken });
      assert.equal(rotated.kind, "rotated");
      tokens = rotated.tokens;
      owner.setAuth(tokens.accessToken);
      refreshAt = Date.now() + 30_000;
    }
    try {
      const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation("workspaces:ensurePersonal", {});
      const write = (name, args) => owner.mutation(name, { workspaceId, operationId: randomUUID(), ...args });
      const readPlan = localDate => owner.query("planning:getDayPlan", { workspaceId, localDate });
      const blocks = async localDate => (await owner.query("calendar:list", { workspaceId, localDate, view: "day" })).blocks;
      const preview = (localDate, publicId, expectedDayPlanRevision) =>
        write("planning:preview", { localDate, taskPublicIds: [publicId], expectedDayPlanRevision });
      const apply = (proposal, operationId = randomUUID()) =>
        write("planning:apply", { publicId: proposal.publicId, expectedRevision: proposal.revision, operationId });

      const bearer = "klx_" + randomBytes(32).toString("hex");
      await owner.mutation("agentCredentials:issue", { workspaceId, label: "Fanout plan reader", scopes: ["planning:read"],
        expiresAt: Date.now() + 3_600_000, tokenHash: createHash("sha256").update(bearer).digest("hex") });
      async function readerPlan(date) {
        const response = await fetch(new URL("/api/v1/planning/day", siteUrl), { method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
          body: JSON.stringify({ workspacePublicId, date, timezone: "UTC" }), signal: AbortSignal.timeout(10_000) });
        assert.equal(response.status, 200);
        return (await response.json()).dayPlan;
      }

      const day = 86_400_000;
      const monday = new Date(Date.now() + 7 * day);
      monday.setUTCDate(monday.getUTCDate() + (8 - monday.getUTCDay()) % 7);
      monday.setUTCHours(0, 0, 0, 0);
      const [firstDate, unrelatedDate, lastDate] = [0, 1, 2].map(offset =>
        new Date(monday.getTime() + offset * day).toISOString().slice(0, 10));
      const task = "many-blocks";
      const unrelated = "other-work";
      for (const publicId of [task, unrelated]) {
        await write("tasks:apply", { command: { kind: "task.create", publicId, title: publicId,
          status: "ready", estimateMinutes: 30 } });
      }
      for (const [date, publicId] of [[firstDate, task], [unrelatedDate, unrelated], [lastDate, unrelated]]) {
        const proposal = await preview(date, publicId, null);
        assert.equal(proposal.placements[0].taskPublicId, publicId);
        await apply(proposal);
      }
      // The planner placed one task block on Monday. Wednesday's manual block is
      // outside the forward scan and belongs to its published plan only by overlap.
      for (let index = 0; index < 511; index++) {
        await refreshIfDue();
        const startAt = monday.getTime() + (12 * 60 + index) * 60_000;
        await write("calendar:apply", { command: { kind: "block.create", publicId: "monday-" + index,
          taskPublicId: task, timezone: "UTC", startAt, endAt: startAt + 60_000 } });
      }
      const finalStart = Date.parse(lastDate + "T11:00:00Z");
      await write("calendar:apply", { command: { kind: "block.create", publicId: "wednesday-manual",
        taskPublicId: task, timezone: "UTC", startAt: finalStart, endAt: finalStart + 30 * 60_000 } });
      assert.equal((await blocks(firstDate)).filter(block => block.taskPublicId === task).length, 512);
      const title = "Review the calibration";
      await write("tasks:apply", { command: { kind: "task.update", publicId: task, expectedRevision: 1, patch: { title } } });
      await write("tasks:apply", { command: { kind: "task.update", publicId: unrelated, expectedRevision: 1,
        patch: { title: "Unrelated edit" } } });
      for (const date of [firstDate, unrelatedDate, lastDate]) {
        assert.partialDeepStrictEqual(await readPlan(date), { needsReplan: false, revision: 1 });
      }
      const lastBlocks = await blocks(lastDate);
      assert.deepEqual(lastBlocks.map(block => block.taskPublicId), [unrelated, task]);

      const update = { operationId: randomUUID(), command: { kind: "task.update", publicId: task, expectedRevision: 2,
        patch: { priority: "high" } } };
      const receipt = await write("tasks:apply", update);
      for (const date of [firstDate, lastDate]) {
        const plan = await readPlan(date);
        assert.equal(plan.needsReplan, true, date + " requires review");
        assert.deepEqual(plan.staleTaskPublicIds, [task]);
        assert.equal(plan.revision, 2);
      }
      const reader = await readerPlan(lastDate);
      assert.equal(reader.needsReplan, true);
      assert.deepEqual(reader.reviewTasks, { items: [{ publicId: task, title }], partial: false });
      assert.partialDeepStrictEqual(await readPlan(unrelatedDate), { needsReplan: false, revision: 1 });

      const review = await preview(lastDate, task, reader.revision);
      assert.deepEqual(review.confirmedTaskPublicIds, [task]);
      assert.deepEqual(review.placements, []);
      const reviewOperation = randomUUID();
      const reviewed = await apply(review, reviewOperation);
      assert.deepEqual(await apply(review, reviewOperation), reviewed);
      assert.deepEqual(await write("tasks:apply", update), receipt);
      const current = await readerPlan(lastDate);
      assert.equal(current.needsReplan, false);
      assert.equal(current.revision, 3);
      assert.equal(current.reviewTasks, undefined);
      assert.deepEqual(await blocks(lastDate), lastBlocks);
      assert.deepEqual((await readPlan(firstDate)).staleTaskPublicIds, [task]);
      assert.partialDeepStrictEqual(await readPlan(unrelatedDate), { needsReplan: false, revision: 1 });
    } finally {
      await anonymous.mutation("auth:signOut", { refreshToken: tokens.refreshToken });
    }
  }, 3596);
});
