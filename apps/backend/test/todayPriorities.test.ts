import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { insertWorkspace, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

test.each(["planned", "unplanned"] as const)("Today returns the highest priority %s work across active statuses", async section => {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agenda.ts": () => import("../convex/agenda"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const user = await t.run(({ db }) => db.insert("users", {}));
  const owner = t.withIdentity({ subject: user });
  const { _id: workspaceId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const localDate = "2027-01-01";
  const plannedDate = section === "planned" ? localDate : undefined;
  const args = { workspaceId, localDate, timezone: "UTC", asOf: Date.parse("2027-01-01T12:00Z") };
  const preview = async () => {
    const result = (await owner.query(anyApi.agenda.today, args))[section];
    return { ids: result.items.map((item: { publicId: string }) => item.publicId), partial: result.partial };
  };
  const urgent = await t.run(async ({ db }) => {
    const other = await insertWorkspace(db, "other");
    await db.insert("tasks", taskRecord(other, "foreign", { plannedDate, priority: "urgent", rank: -10 }));
    await db.insert("tasks", taskRecord(workspaceId, "different-date", { plannedDate: "2027-01-02", priority: "urgent" }));
    await db.insert("tasks", taskRecord(workspaceId, "done", { plannedDate, priority: "urgent", status: "done" }));
    for (let rank = 0; rank < 7; rank++) await db.insert("tasks", taskRecord(workspaceId, "normal-" + rank, { plannedDate, rank }));
    return db.insert("tasks", taskRecord(workspaceId, "urgent", { plannedDate, priority: "urgent", rank: -1 }));
  });
  expect(await preview()).toEqual({ ids: ["urgent", "normal-0", "normal-1", "normal-2", "normal-3",
    "normal-4", "normal-5", "normal-6"], partial: false });
  await t.run(async ({ db }) => {
    for (let rank = 7; rank < 12; rank++) await db.insert("tasks", taskRecord(workspaceId, "normal-" + rank, { plannedDate, rank }));
    // A rank edit can put a previously visible urgent task beyond the sampled prefix.
    await db.patch("tasks", urgent, { rank: 100 });
    for (const [publicId, status, rank] of [["high-b", "ready", 80], ["high-A", "waiting", 80],
      ["high-a", "in_progress", 80], ["high-first", "inbox", 50]] as const) {
      await db.insert("tasks", taskRecord(workspaceId, publicId, { plannedDate, status, priority: "high", rank }));
    }
  });
  expect(await preview()).toEqual({ ids: ["urgent", "high-first", "high-A", "high-a", "high-b", "normal-0",
    "normal-1", "normal-2"], partial: true });
  await t.run(async ({ db }) => {
    for (const suffix of ["j", "i", "h", "g", "f", "e", "d", "c", "b", "a", "A"]) {
      await db.insert("tasks", taskRecord(workspaceId, "tie-" + suffix, { plannedDate, priority: "urgent", rank: 90 }));
    }
  });
  expect(await preview()).toEqual({ ids: ["tie-A", "tie-a", "tie-b", "tie-c", "tie-d", "tie-e", "tie-f", "tie-g"],
    partial: true });
});
