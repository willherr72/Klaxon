import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const date = Date.parse;
const operation = () => ({ operationId: crypto.randomUUID() });

beforeEach(() => { process.env.CONVEX_SITE_URL = "https://example-site.convex.site"; });
afterEach(() => { vi.restoreAllMocks(); delete process.env.CONVEX_SITE_URL; });

async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/alertKeys.ts": () => import("../convex/alertKeys"),
    "../convex/http.ts": () => import("../convex/http"),
    "../convex/reminders.ts": () => import("../convex/reminders"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [ownerId, readerId] = await t.run(async ({ db }) => [await db.insert("users", {}), await db.insert("users", {})]);
  const owner = t.withIdentity({ subject: ownerId });
  const reader = t.withIdentity({ subject: readerId });
  const { _id: workspaceId, publicId: workspacePublicId } = await owner.mutation(anyApi.workspaces.ensurePersonal, {});
  const read = (key: string) => t.fetch("/alerts/plan", { method: "POST", headers: { authorization: `Bearer ${key}` } });
  return { t, ownerId, readerId, owner, reader, workspaceId, workspacePublicId, read };
}

test("a phone's key reads the alert plan the planner hands over, and nothing else", async () => {
  const now = date("2027-04-01T12:00Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { t, ownerId, owner, workspaceId, workspacePublicId, read } = await fixture();
  const create = (reminder: Record<string, unknown>) => owner.mutation(anyApi.reminders.create, { workspaceId, ...operation(), reminder });
  await create({ title: "Later", dueAt: now + 3_600_000, priority: "high", description: "  Bring the forms  " });
  await create({ title: "Overdue", dueAt: now - 60_000, recurrence: { kind: "daily" } });
  const done = await create({ title: "Answered", dueAt: now + 60_000 });
  const answered = await owner.query(anyApi.reminders.get, { workspaceId, publicId: done.targetPublicId });
  await owner.mutation(anyApi.reminders.complete, { workspaceId, ...operation(), publicId: answered.publicId,
    expectedRevision: answered.revision, occurrencePublicId: answered.occurrence.publicId });
  await t.run(({ db }) => db.insert("reminders", { workspaceId, ...recordVersion, publicId: "legacy", title: "Dormant",
    state: "pending", priority: "normal", dueAt: now - 1, timezone: "UTC", source: { kind: "legacy", source: "v1" } }));

  const issued = await owner.mutation(anyApi.alertKeys.issue, { workspaceId });
  expect(issued.url).toBe("https://example-site.convex.site/alerts/plan");
  expect(issued.key).toMatch(/^kla_[A-Za-z0-9_-]{43}$/);
  const response = await read(issued.key);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const plan = await response.json();
  expect(plan).toMatchObject({ scope: `${ownerId}/${workspaceId}`, workspace: workspacePublicId });
  expect(plan.items.map((item: { title: string }) => item.title)).toEqual(["Overdue", "Later"]);
  expect(plan.items[0]).toMatchObject({ priority: "normal", repeats: true, at: now - 60_000, revision: 1 });
  expect(plan.items[1]).toMatchObject({ priority: "high", repeats: false, description: "Bring the forms" });
  expect(Object.keys(plan.items[1]).sort()).toEqual(["at", "description", "id", "priority", "reminder", "repeats", "revision", "title"]);
  const stored = await t.run(({ db }) => db.query("alertKeys").collect());
  expect(JSON.stringify(stored)).not.toContain(issued.key);

  for (const header of ["", "Bearer ", `Bearer ${issued.key}x`, `Basic ${issued.key}`, "Bearer kla_" + "A".repeat(43)]) {
    const rejected = await t.fetch("/alerts/plan", { method: "POST", headers: header ? { authorization: header } : {} });
    expect(rejected.status).toBe(401);
  }
});

test("keys end with expiry, lost access, and a sixth phone, and only members get one", async () => {
  const now = date("2027-04-01T12:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { t, readerId, owner, reader, workspaceId, read } = await fixture();
  await expect(t.mutation(anyApi.alertKeys.issue, { workspaceId })).rejects.toThrow();
  await expect(reader.mutation(anyApi.alertKeys.issue, { workspaceId })).rejects.toThrow();

  const aging = await owner.mutation(anyApi.alertKeys.issue, { workspaceId });
  clock.mockReturnValue(now + 30 * 86_400_000 + 1_000);
  expect((await read(aging.key)).status).toBe(401);

  const keys = [];
  for (let phone = 0; phone < 6; phone++) {
    clock.mockReturnValue(now + 31 * 86_400_000 + phone);
    keys.push((await owner.mutation(anyApi.alertKeys.issue, { workspaceId })).key);
  }
  expect((await read(keys[0])).status).toBe(401);
  for (const key of keys.slice(1)) expect((await read(key)).status).toBe(200);
  expect(await t.run(({ db }) => db.query("alertKeys").collect())).toHaveLength(5);

  const membership = await t.run(async ({ db }) => {
    await db.insert("memberships", { workspaceId, userId: readerId, role: "reader", publicId: "reader", ...recordVersion });
    return db.query("memberships").withIndex("by_workspace_user", q => q.eq("workspaceId", workspaceId).eq("userId", readerId)).unique();
  });
  const readerKey = (await reader.mutation(anyApi.alertKeys.issue, { workspaceId })).key;
  expect((await read(readerKey)).status).toBe(200);
  await t.run(({ db }) => db.delete("memberships", membership!._id));
  expect((await read(readerKey)).status).toBe(401);
});
