import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function setup() {
  const backend = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/captures.ts": () => import("../convex/captures"),
    "../convex/backups.ts": () => import("../convex/backups"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
  } });
  const [owner, visitor] = await backend.run(async ({db}) => [await db.insert("users", {}), await db.insert("users", {})]);
  const client = backend.withIdentity({ subject: owner });
  const other = backend.withIdentity({ subject: visitor });
  const { _id: workspaceId } = await client.mutation(anyApi.workspaces.ensurePersonal, {});
  return { backend, client, other, visitor, workspaceId };
}

test("a full Unicode capture can be saved, edited, retried and promoted without losing its text", async () => {
  const { backend, client, workspaceId } = await setup();
  const body = "界".repeat(32_768);
  const publicId = "long-capture";
  const create = { workspaceId, operationId: crypto.randomUUID(), command: { kind: "capture.create", publicId, body } };
  const receipt = await client.mutation(anyApi.captures.apply, create);
  expect(await client.mutation(anyApi.captures.apply, create)).toEqual(receipt);
  await expect(client.mutation(anyApi.captures.apply, { ...create, command: { ...create.command, body: body.slice(1) } }))
    .rejects.toThrow(/OPERATION_ID_CONFLICT/);
  const edited = "X" + "\u0001".repeat(32_766) + "Y";
  const update = { workspaceId, operationId: crypto.randomUUID(), command: {
    kind: "capture.update", publicId, expectedRevision: 1, body: edited, tags: ["review"],
  } };
  const updated = await client.mutation(anyApi.captures.apply, update);
  expect(await client.mutation(anyApi.captures.apply, update)).toEqual(updated);
  await expect(client.mutation(anyApi.captures.apply, { ...update, operationId: crypto.randomUUID(),
    command: { ...update.command, expectedRevision: 2, body: edited + "Z" } })).rejects.toThrow(/INVALID_ARGUMENT/);
  await client.mutation(anyApi.captures.apply, { workspaceId, operationId: crypto.randomUUID(), command: {
    kind: "capture.promote", publicId, expectedRevision: 2, taskPublicId: "promoted", title: "Review note",
  } });
  const task = await backend.run(({ db }) => db.query("tasks").unique());
  expect(task?.description === edited).toBe(true);
  await backend.run(async ({ db }) => {
    expect(await db.query("captures").collect()).toHaveLength(1);
    expect(await db.query("operationReceipts").collect()).toHaveLength(3);
  });
  const { archive } = await client.query(anyApi.backups.exportWorkspace, { workspaceId });
  const copy = await client.mutation(anyApi.backups.restoreWorkspace, { archive, operationId: crypto.randomUUID() });
  expect(copy.workspaceId).not.toBe(workspaceId);
  const restored = await client.query(anyApi.captures.get, { workspaceId: copy.workspaceId, publicId });
  expect(restored.body === edited).toBe(true);
  const promoted = await backend.run(({ db }) => db.get("tasks", restored.promotedTaskId));
  expect(promoted?.workspaceId).toBe(copy.workspaceId);
  expect(promoted?.description === edited).toBe(true);
});

test("quick capture, search and promotion preserve one source across retries", async () => {
  const { backend, client, other, workspaceId } = await setup();
  const args = { workspaceId, operationId: crypto.randomUUID(), command: {
    kind: "capture.create", publicId: "thought", body: "Call the roofer\nAsk about Friday", tags: ["home"],
  }};
  const created = await client.mutation(anyApi.captures.apply, args);
  // Existing version-1 receipts for this exact small request must still replay after upgrade.
  const receipt = await backend.run(({ db }) => db.query("operationReceipts").unique());
  expect(receipt).toMatchObject({ fingerprintVersion: 1, inputFingerprint: "d849894c773035d3d88ac7b0bd37d86263961fd2567e58922c0eeb5a4e1e0fdf" });
  expect(await client.mutation(anyApi.captures.apply, args)).toEqual(created);
  const page = { workspaceId, paginationOpts: { numItems: 10, cursor: null } };
  const inbox = await client.query(anyApi.captures.list, page);
  expect(inbox.page).toHaveLength(1);
  expect(inbox.page[0]).toMatchObject({ body: args.command.body, source: { kind: "manual" } });
  expect((await client.query(anyApi.captures.search, { ...page, text: "roofer" })).page).toHaveLength(1);
  await expect(other.query(anyApi.captures.search, { ...page, text: "roofer" })).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  const promote = { workspaceId, operationId: crypto.randomUUID(), command: {
    kind: "capture.promote", publicId: "thought", expectedRevision: 1, taskPublicId: "quote", title: "Get roofing quote",
  }};
  const promoted = await client.mutation(anyApi.captures.apply, promote);
  expect(await client.mutation(anyApi.captures.apply, promote)).toEqual(promoted);
  expect((await client.query(anyApi.captures.list, page)).page).toEqual([]);
  const [result] = (await client.query(anyApi.captures.search, { ...page, text: "roofer" })).page;
  expect(result).toMatchObject({ publicId: "thought", body: args.command.body, tags: ["home"],
    revision: 2, promotedTaskPublicId: "quote" });
  expect(result.promotedTaskPublicId).not.toBe(result.promotedTaskId);
  expect(await client.query(anyApi.captures.get, { workspaceId, publicId: "thought" }))
    .toMatchObject({ revision: 2, promotedTaskId: result.promotedTaskId });
  await expect(client.mutation(anyApi.captures.apply, { ...promote, operationId: crypto.randomUUID() })).rejects.toThrow(/REVISION_CONFLICT/);
  await backend.run(async ({ db }) => {
    const task = await db.query("tasks").unique();
    expect(task).toMatchObject({ publicId: "quote", status: "inbox", tags: ["home"], description: args.command.body,
      source: { kind: "capture", captureId: inbox.page[0]._id } });
    expect(task?.deadline).toBeUndefined();
    expect(task?.plannedDate).toBeUndefined();
    expect(await db.get(inbox.page[0]._id)).toMatchObject({ promotedTaskId: task?._id, revision: 2 });
  });
});

test("capture lookup returns the current revision to authorized readers after it leaves search", async () => {
  const { backend, client, other, visitor, workspaceId } = await setup();
  const args = { workspaceId, publicId: "ideas" };
  const foreign = await other.mutation(anyApi.workspaces.ensurePersonal, {});
  const apply = (command: object) => client.mutation(anyApi.captures.apply, {
    workspaceId, operationId: crypto.randomUUID(), command: { publicId: args.publicId, ...command },
  });
  await apply({ kind: "capture.create", body: "Paint the porch" });
  await apply({ kind: "capture.update", expectedRevision: 1, body: "Replace the railing", tags: ["home"] });
  expect((await client.query(anyApi.captures.search, {
    workspaceId, text: "porch", paginationOpts: { cursor: null, numItems: 5 },
  })).page).toEqual([]);
  await expect(backend.query(anyApi.captures.get, args)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(other.query(anyApi.captures.get, args)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  expect(await other.query(anyApi.captures.get, { ...args, workspaceId: foreign._id })).toBeNull();
  await backend.run(({ db }) => db.insert("memberships", {
    workspaceId, userId: visitor, role: "reader", publicId: "reader", ...recordVersion,
  }));
  expect(await other.query(anyApi.captures.get, args)).toMatchObject({
    revision: 2, body: "Replace the railing", tags: ["home"],
  });
  expect(await other.query(anyApi.captures.get, { ...args, publicId: "missing" })).toBeNull();
  await expect(other.query(anyApi.captures.get, { ...args, publicId: "invalid id" })).rejects.toThrow(/INVALID_ARGUMENT/);
  await apply({ kind: "capture.archive", expectedRevision: 2 });
  expect(await other.query(anyApi.captures.get, args)).toMatchObject({ revision: 3, archivedAt: expect.any(Number) });
});

test("reader search pages retain notes and link only to usable task IDs in the same workspace", async () => {
  const { backend, other, visitor, workspaceId } = await setup();
  const foreign = await other.mutation(anyApi.workspaces.ensurePersonal, {});
  await backend.run(async ({ db }) => {
    await db.insert("memberships", { workspaceId, userId: visitor, role: "reader", publicId: "reader", ...recordVersion });
    const task = await db.insert("tasks", taskRecord(workspaceId, "roof/quote"));
    const deleted = await db.insert("tasks", taskRecord(workspaceId, "deleted"));
    const invalid = await db.insert("tasks", taskRecord(workspaceId, "broken id"));
    const outside = await db.insert("tasks", taskRecord(foreign._id, "outside"));
    await db.delete("tasks", deleted);
    const note = { workspaceId, body: "Searchable note", tags: [], ...recordVersion };
    await db.insert("captures", { ...note, publicId: "promoted", promotedTaskId: task });
    await db.insert("captures", { ...note, publicId: "lost", promotedTaskId: deleted });
    await db.insert("captures", { ...note, publicId: "invalid", promotedTaskId: invalid });
    await db.insert("captures", { ...note, publicId: "misdirected", promotedTaskId: outside });
    await db.insert("captures", { ...note, publicId: "archived", archivedAt: 1 });
    await db.insert("captures", { ...note, workspaceId: foreign._id, publicId: "foreign", promotedTaskId: task });
  });
  const search = (cursor: string | null) => other.query(anyApi.captures.search, {
    workspaceId, text: "Searchable", paginationOpts: { numItems: 2, cursor },
  });
  const first = await search(null);
  const second = await search(first.continueCursor);
  const third = await search(second.continueCursor);
  expect([first, second, third].map(result => result.page.length)).toEqual([2, 2, 1]);
  expect(third.isDone).toBe(true);
  const links = [...first.page, ...second.page, ...third.page].map(row => [row.publicId, row.promotedTaskPublicId]);
  expect(Object.fromEntries(links)).toStrictEqual({
    promoted: "roof/quote", lost: undefined, invalid: undefined, misdirected: undefined, archived: undefined,
  });
});

test("triage retains archived notes and rejects stale edits and promotion collisions", async () => {
  const { backend, client, other, workspaceId } = await setup();
  const apply = (command: object) => client.mutation(anyApi.captures.apply, {
    workspaceId, operationId: crypto.randomUUID(), command,
  });
  const create = { kind: "capture.create", publicId: "ideas", body: "Paint the porch", tags: ["house"] };
  await expect(apply({ ...create, body: "  " })).rejects.toThrow(/INVALID_ARGUMENT/);
  await expect(other.mutation(anyApi.captures.apply, { workspaceId, operationId: crypto.randomUUID(), command: create }))
    .rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await apply(create);
  await apply({ kind: "capture.update", publicId: "ideas", expectedRevision: 1, body: "Paint the fence" });
  await expect(apply({ kind: "capture.archive", publicId: "ideas", expectedRevision: 1 })).rejects.toThrow(/REVISION_CONFLICT/);
  await backend.run(({ db }) => db.insert("tasks", {
    workspaceId, publicId: "painting", title: "Existing project", status: "ready", priority: "none",
    rank: 0, revision: 1, createdAt: 1, updatedAt: 1,
  }));
  await expect(apply({ kind: "capture.promote", publicId: "ideas", expectedRevision: 2, taskPublicId: "painting", title: "Paint" }))
    .rejects.toThrow(/ALREADY_EXISTS/);
  const args = { workspaceId, paginationOpts: { cursor: null, numItems: 5 } };
  expect((await client.query(anyApi.captures.list, args)).page[0]).toMatchObject({ revision: 2, tags: ["house"] });
  await apply({ kind: "capture.archive", publicId: "ideas", expectedRevision: 2 });
  expect((await client.query(anyApi.captures.list, args)).page).toEqual([]);
  expect((await client.query(anyApi.captures.search, { ...args, text: "fence" })).page[0])
    .toMatchObject({ publicId: "ideas", revision: 3 });
});
