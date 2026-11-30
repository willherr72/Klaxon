import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { dayNoteSearchExcerpt } from "../convex/model/dayNoteSearchExcerpt";
import { recordVersion } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function setup() {
  const backend = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/dayNotes.ts": () => import("../convex/dayNotes"),
    "../convex/organization.ts": () => import("../convex/organization"),
  } });
  const owner = await backend.run(({ db }) => db.insert("users", {}));
  const client = backend.withIdentity({ subject: owner });
  const { _id: workspaceId } = await client.mutation(anyApi.workspaces.ensurePersonal, {});
  const date = { workspaceId, localDate: "2028-02-29" };
  const save = { ...date, operationId: crypto.randomUUID(), expectedRevision: 0, body: "  Morning 🌤\n" };
  return { backend, client, owner, date, save };
}

test("command search shows the matched passage in a long day note", async () => {
  const { client, date, save } = await setup();
  const body = "🌤 ".repeat(201) + "Pressure valve inspected." + " 🔧".repeat(201);
  const { targetPublicId } = await client.mutation(anyApi.dayNotes.save, { ...save, body });
  const { notes } = await client.query(anyApi.organization.search, { workspaceId: date.workspaceId, text: "pressure" });
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ publicId: targetPublicId, localDate: date.localDate });
  expect(notes[0].excerpt).toContain("Pressure valve inspected.");
  expect(notes[0].excerpt).toMatch(/^….*…$/u);
  expect(notes[0].excerpt.length).toBeLessThanOrEqual(320);
  expect(notes[0].excerpt).not.toMatch(/[\uD800-\uDFFF]/u);
});

test("note previews handle literal punctuation, separated search words, and clipped emoji", () => {
  const body = "🔧".repeat(220) + " Pump [B] finished its inspection.";
  expect(dayNoteSearchExcerpt(body, "pump [b]")).toContain("Pump [B] finished");
  expect(dayNoteSearchExcerpt(body, "pump inspection")).toContain("Pump [B] finished");
  const short = "Inspected pump 🔧.";
  expect(dayNoteSearchExcerpt(short, "Inspected")).toBe(short);
  const preview = dayNoteSearchExcerpt("a" + "🔧".repeat(200), "a");
  expect(preview).not.toMatch(/[\uD800-\uDFFF]/u);
});

test("create and clear one note per local date with stale-write protection and exact replay", async () => {
  const { backend, client, owner, date, save } = await setup();
  expect(await client.query(anyApi.dayNotes.get, date)).toEqual({ note: null });
  const created = await client.mutation(anyApi.dayNotes.save, save);
  const publicId = created.targetPublicId;
  expect(await client.query(anyApi.dayNotes.get, date)).toEqual({ note: { publicId, revision: 1, localDate: date.localDate, body: save.body } });
  const clear = { ...save, operationId: crypto.randomUUID(), expectedRevision: 1, body: "" };
  expect(await client.mutation(anyApi.dayNotes.save, clear)).toMatchObject({ targetPublicId: publicId, revision: 2 });
  expect(await client.mutation(anyApi.dayNotes.save, save)).toEqual(created);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, body: "" })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  await expect(client.mutation(anyApi.dayNotes.save, { ...clear, operationId: crypto.randomUUID() })).rejects.toThrow(/REVISION_CONFLICT/);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, operationId: crypto.randomUUID() })).rejects.toThrow(/REVISION_CONFLICT/);
  expect(await client.query(anyApi.dayNotes.get, date)).toEqual({ note: { publicId, revision: 2, localDate: date.localDate, body: "" } });
  await backend.run(async ({ db }) => {
    const events = await db.query("activityEvents").collect();
    const receipts = await db.query("operationReceipts").collect();
    expect(events).toHaveLength(2);
    expect(receipts).toHaveLength(2);
    expect(events[1]).toMatchObject({ actor: { kind: "user", userId: owner }, origin: "app", target: { kind: "day_note" },
      targetPublicId: publicId, beforeRevision: 1, afterRevision: 2 });
    expect(JSON.stringify([events, receipts])).not.toContain("Morning");
  });
});

test("imported notes keep their identity and provenance and ambiguous restored dates refuse changes", async () => {
  const { backend, client, date, save } = await setup();
  const existing = { ...date, ...recordVersion, revision: 9, publicId: "imported-id", body: "Earlier",
    tags: ["research"], source: { kind: "legacy" as const, source: "legacy local" } };
  const id = await backend.run(({ db }) => db.insert("dayNotes", existing));
  expect(await client.mutation(anyApi.dayNotes.save, { ...save, expectedRevision: 9 })).toMatchObject({
    targetPublicId: existing.publicId, revision: 10,
  });
  const duplicate = { ...existing, publicId: "second-id" };
  const edited = await backend.run(async ({ db }) => {
    const note = await db.get(id);
    expect(note).toMatchObject({ ...existing, revision: 10, body: save.body, updatedAt: expect.any(Number) });
    expect(note?.updatedAt).toBeGreaterThan(existing.updatedAt);
    await db.insert("dayNotes", duplicate);
    return note;
  });
  await expect(client.query(anyApi.dayNotes.get, date)).rejects.toThrow(/DAY_NOTE_DATE_CONFLICT/);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, operationId: crypto.randomUUID(), expectedRevision: 10 }))
    .rejects.toThrow(/DAY_NOTE_DATE_CONFLICT/);
  expect(await client.query(anyApi.dayNotes.get, { ...date, localDate: "2028-03-01" })).toEqual({ note: null });
  await backend.run(async ({ db }) => {
    expect(await db.query("dayNotes").collect()).toMatchObject([edited, duplicate]);
    expect(await db.query("operationReceipts").collect()).toHaveLength(1);
  });
});

test("workspace writers can save, readers can read, and retries require current write access", async () => {
  const { backend, client, date, save } = await setup();
  const { userId, membershipId } = await backend.run(async ({ db }) => {
    const userId = await db.insert("users", {});
    const membershipId = await db.insert("memberships", { workspaceId: date.workspaceId, role: "planner", userId, publicId: "planner", ...recordVersion });
    return { userId, membershipId };
  });
  const member = backend.withIdentity({ subject: userId });
  expect(await member.mutation(anyApi.dayNotes.save, save)).toMatchObject({ revision: 1 });
  await backend.run(({ db }) => db.patch(membershipId, { role: "reader" }));
  expect(await member.query(anyApi.dayNotes.get, date)).toMatchObject({ note: { revision: 1, body: save.body } });
  await expect(member.mutation(anyApi.dayNotes.save, save)).rejects.toThrow(/FORBIDDEN/);
  await expect(member.mutation(anyApi.dayNotes.save, { ...save, operationId: crypto.randomUUID(), expectedRevision: 1 }))
    .rejects.toThrow(/FORBIDDEN/);
  await expect(backend.query(anyApi.dayNotes.get, date)).rejects.toThrow(/UNAUTHENTICATED/);
  const { _id: workspaceId } = await member.mutation(anyApi.workspaces.ensurePersonal, {});
  expect(await member.query(anyApi.dayNotes.get, { ...date, workspaceId })).toEqual({ note: null });
  await expect(client.query(anyApi.dayNotes.get, { ...date, workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, workspaceId })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
});

test("validate dates and revisions and accept up to the v1 limit of 65,536 Unicode characters", async () => {
  const { client, date, save } = await setup();
  for (const localDate of ["2027-02-29", "0000-01-01", "2028-2-29"]) {
    await expect(client.query(anyApi.dayNotes.get, { ...date, localDate })).rejects.toThrow(/INVALID_ARGUMENT/);
    await expect(client.mutation(anyApi.dayNotes.save, { ...save, localDate })).rejects.toThrow(/INVALID_ARGUMENT/);
  }
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, expectedRevision: -1 })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, expectedRevision: 1 })).rejects.toThrow(/REVISION_CONFLICT/);
  const body = "🌻".repeat(65_536);
  await expect(client.mutation(anyApi.dayNotes.save, { ...save, body: body + "x" })).rejects.toThrow(/INVALID_ARGUMENT/);
  expect(await client.mutation(anyApi.dayNotes.save, { ...save, body })).toMatchObject({ revision: 1 });
  expect((await client.query(anyApi.dayNotes.get, date)).note.body).toEqual(body);
});
