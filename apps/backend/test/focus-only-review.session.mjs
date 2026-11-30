import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { ConvexHttpClient } from "convex/browser";
import { withLocalProvider } from "./provider.local.mjs";

test("an owner and a planning reader can review a changed task retained only in the published focus list", { timeout: 180_000 }, async () => {
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const account = { username: "focus-" + randomUUID(), password: randomBytes(24).toString("hex") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, account);
    const anonymous = new ConvexHttpClient(url, { logger: false });
    const session = await anonymous.mutation("auth:signInWithUsernamePassword", account);
    assert.equal(session.status, "complete");
    const owner = new ConvexHttpClient(url, { auth: session.tokens.accessToken, logger: false });
    try {
      const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation("workspaces:ensurePersonal", {});
      const write = (endpoint, args) => owner.mutation(endpoint, { workspaceId, operationId: randomUUID(), ...args });
      const task = command => write("tasks:apply", { command });
      const block = command => write("calendar:apply", { command });
      const readPlan = localDate => owner.query("planning:getDayPlan", { workspaceId, localDate });
      const preview = (localDate, publicId, expectedDayPlanRevision) =>
        write("planning:preview", { localDate, taskPublicIds: [publicId], expectedDayPlanRevision });
      const apply = proposal => write("planning:apply", { publicId: proposal.publicId, expectedRevision: proposal.revision });
      const bearer = "klx_" + randomBytes(32).toString("hex");
      await owner.mutation("agentCredentials:issue", { workspaceId, label: "Focus reader", scopes: ["planning:read"],
        expiresAt: Date.now() + 3_600_000, tokenHash: createHash("sha256").update(bearer).digest("hex") });
      async function readerPlan(date) {
        const response = await fetch(new URL("/api/v1/planning/day", siteUrl), { method: "POST", redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
          body: JSON.stringify({ workspacePublicId, date, timezone: "UTC" }), signal: AbortSignal.timeout(10_000) });
        assert.equal(response.status, 200);
        return (await response.json()).dayPlan;
      }
      const monday = new Date();
      monday.setUTCDate(monday.getUTCDate() + 7 + (8 - monday.getUTCDay()) % 7);
      const date = monday.toISOString().slice(0, 10);
      const unrelatedDate = new Date(monday.getTime() + 86_400_000).toISOString().slice(0, 10);
      const publicId = "focus-only";
      const title = "Calibrate the bench scale";
      await task({ kind: "task.create", publicId, title, estimateMinutes: 30, status: "ready" });
      await task({ kind: "task.create", publicId: "unrelated", title: "Assemble documentation", estimateMinutes: 30, status: "ready" });
      await apply(await preview(unrelatedDate, "unrelated", null));
      const control = await readPlan(unrelatedDate);
      assert.equal(control.needsReplan, false);

      const startAt = Date.parse(date + "T10:00:00Z");
      await block({ kind: "block.create", publicId: "temporary", taskPublicId: publicId, startAt,
        endAt: startAt + 30 * 60_000, timezone: "UTC" });
      const covered = await preview(date, publicId, null);
      assert.deepEqual(covered.placements, []);
      assert.deepEqual(covered.unscheduled, []);
      await apply(covered);
      await block({ kind: "block.remove", publicId: "temporary", expectedRevision: 1 });

      const storedTask = await owner.query("tasks:get", { workspaceId, publicId });
      assert.equal(storedTask.deadline, undefined);
      assert.equal(storedTask.plannedDate, undefined);
      const schedule = await owner.query("calendar:list", { workspaceId, localDate: date, view: "day" });
      assert.deepEqual(schedule.blocks, []);
      assert.partialDeepStrictEqual(await readPlan(date), { needsReplan: false, revision: 1, focusTaskIds: [storedTask._id] });
      assert.partialDeepStrictEqual(await readerPlan(date), { needsReplan: false, focusTaskPublicIds: [publicId] });

      await task({ kind: "task.update", publicId, expectedRevision: 1, patch: { priority: "urgent" } });
      const flagged = await readPlan(date);
      assert.equal(flagged.needsReplan, true, "the published focus list is the only link to the edited task");
      assert.deepEqual(flagged.staleTaskPublicIds, [publicId]);
      assert.equal(flagged.revision, 2);
      assert.partialDeepStrictEqual(await readerPlan(date), { needsReplan: true, revision: 2,
        reviewTasks: { items: [{ publicId, title }], partial: false } });
      assert.deepEqual(await readPlan(unrelatedDate), control);

      const reviewed = await preview(date, publicId, flagged.revision);
      assert.deepEqual(reviewed.placements.map(item => item.taskPublicId), [publicId]);
      await apply(reviewed);
      assert.partialDeepStrictEqual(await readPlan(date), { needsReplan: false, revision: 3, focusTaskIds: [storedTask._id] });
      const current = await readerPlan(date);
      assert.deepEqual(current.focusTaskPublicIds, [publicId]);
      assert.equal(current.needsReplan, false);
      assert.equal(current.reviewTasks, undefined);
      assert.deepEqual(await readPlan(unrelatedDate), control);
    } finally {
      await anonymous.mutation("auth:signOut", { refreshToken: session.tokens.refreshToken });
    }
  }, 3598);
});
