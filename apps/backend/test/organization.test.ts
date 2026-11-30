import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

function organizationBackend() {
  return convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/workspaces.ts": () => import("../convex/workspaces"),
    "../convex/organization.ts": () => import("../convex/organization"),
  } });
}

test("planner search spans planning text and linked IDs within the signed-in workspace", async () => {
  const t = organizationBackend();
  const owner = await t.run(({db}) => db.insert("users", {}));
  const other = await t.run(({db}) => db.insert("users", {}));
  const client = t.withIdentity({subject:owner});
  const { _id: workspaceId } = await client.mutation(anyApi.workspaces.ensurePersonal, {});
  const { _id: elsewhere } = await t.withIdentity({subject:other}).mutation(anyApi.workspaces.ensurePersonal, {});
  await t.run(async ({db}) => {
    const taskId = await db.insert("tasks", {...taskRecord(workspaceId,"quote"), title:"Paint quote", description:"Primer schedule"});
    await db.insert("dayNotes",{workspaceId,publicId:"note",localDate:"2026-12-01",body:"Primer arrives today",...recordVersion});
    await db.insert("externalLinks",{workspaceId,taskId,publicId:"issue",provider:"linear",relationship:"reference",
      externalObjectId:"DEV-217",...recordVersion});
    await db.insert("tasks",{...taskRecord(elsewhere,"secret"),title:"Primer private"});
  });
  const search = (text: string) => client.query(anyApi.organization.search,{workspaceId,text});
  expect((await search("paint")).tasks).toMatchObject([{publicId:"quote"}]);
  expect(await search("primer")).toMatchObject({ tasks:[{publicId:"quote"}], notes:[{localDate:"2026-12-01"}] });
  expect((await search("DEV-217")).tasks).toMatchObject([{publicId:"quote"}]);
  await expect(client.query(anyApi.organization.search,{workspaceId:elsewhere,text:"primer"})).rejects.toThrow();
  await expect(search(" ")).rejects.toThrow(/INVALID_ARGUMENT/);

  const [projectId, unrelated] = await t.run(async ({db}) => [
    await db.insert("projects",{workspaceId,publicId:"work",name:"Work",rank:1,...recordVersion}),
    await db.insert("projects",{workspaceId:elsewhere,publicId:"work",name:"Elsewhere",rank:1,...recordVersion}),
  ]);
  const args = {workspaceId,projectId,operationId:crypto.randomUUID(),publicId:"sizing",name:"Sizing"};
  const saved = await client.mutation(anyApi.organization.createLane,args);
  expect(await client.mutation(anyApi.organization.createLane,args)).toEqual(saved);
  expect(await client.query(anyApi.organization.lanes,{workspaceId,projectId})).toMatchObject({lanes:[{publicId:"sizing",rank:0}],partial:false});
  await expect(client.mutation(anyApi.organization.createLane,{...args,projectId:unrelated})).rejects.toThrow(/NOT_FOUND/);
});

test("crowded search keeps exact links first and includes a description-only task among the first twelve", async () => {
  const t = organizationBackend();
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const client = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await client.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    for (let i = 0; i < 13; i++) {
      await db.insert("tasks", taskRecord(workspaceId, "title-" + i, {
        title: "Maintenance ticket " + i,
        description: i < 4 ? "Maintenance checklist" : undefined,
      }));
    }
    for (let i = 0; i < 6; i++) {
      const taskId = await db.insert("tasks", taskRecord(workspaceId, "exact-" + i, { description: "Maintenance" }));
      await db.insert("externalLinks", { workspaceId, taskId, publicId: "reference-" + i, provider: "linear",
        relationship: "reference", externalObjectId: "maintenance", ...recordVersion });
    }
    await db.insert("tasks", taskRecord(workspaceId, "description-only", { description: "Maintenance window" }));
  });
  const result = await client.query(api.organization.search, { workspaceId, text: "maintenance" });
  const ids = result.tasks.map(task => task.publicId);
  expect(ids.slice(0, 6).sort()).toEqual(["exact-0", "exact-1", "exact-2", "exact-3", "exact-4", "exact-5"]);
  expect(ids).toContain("description-only");
  expect(ids).toHaveLength(12);
  expect(new Set(ids).size).toBe(12);
  expect(result.partial).toBe(true);
});

test("exact IDs and current Linear keys follow owner consent while manual references and task text stay searchable", async () => {
  const t = organizationBackend();
  const fixture = await t.run(async ({ db }) => {
    const ownerId = await db.insert("users", {});
    const readerId = await db.insert("users", {});
    const workspaceId = await db.insert("workspaces", { ownerId, publicId: "fixture", name: "Fixture", ...recordVersion });
    const ownerMembership = await db.insert("memberships", { workspaceId, userId: ownerId, publicId: "owner", role: "owner", ...recordVersion });
    const readerMembership = await db.insert("memberships", { workspaceId, userId: readerId, publicId: "reader", role: "reader", ...recordVersion });
    const connectionId = await db.insert("integrationConnections", { workspaceId, userId: ownerId, provider: "linear",
      publicId: "fixture-source", accountId: "fixture-account", scopeIds: ["team"],
      requestedScopes: ["read"], grantedScopes: ["read"], state: "active", ...recordVersion });
    const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "fixture", sealed: "fixture" });
    await db.patch(connectionId, { secretRef });
    const mirror = await db.insert("tasks", taskRecord(workspaceId, "mirror", { title: "Calibrate sensor", description: "Inspect housing" }));
    const manual = await db.insert("tasks", taskRecord(workspaceId, "manual"));
    const managedLink = await db.insert("externalLinks", { workspaceId, taskId: mirror, publicId: "managed", provider: "linear",
      relationship: "managed_mirror", connectionId, externalObjectId: "fixture-opaque-id", label: "FIX-42", ...recordVersion });
    await db.insert("externalLinks", { workspaceId, taskId: manual, publicId: "personal", provider: "linear",
      relationship: "reference", externalObjectId: "fixture-opaque-id", label: "FIX-42", ...recordVersion });
    const elsewhere = await db.insert("workspaces", { ownerId, publicId: "other", name: "Other", ...recordVersion });
    const otherTask = await db.insert("tasks", taskRecord(elsewhere, "other"));
    await db.insert("externalLinks", { workspaceId, taskId: otherTask, publicId: "broken-task", provider: "linear",
      relationship: "managed_mirror", connectionId, externalObjectId: "other-task-id", label: "FIX-42", ...recordVersion });
    return { workspaceId, ownerId, readerId, connectionId, managedLink, ownerMembership, readerMembership };
  });
  const { workspaceId, ownerId, readerId, connectionId } = fixture;
  const search = (subject: string, text = "fixture-opaque-id") =>
    t.withIdentity({ subject }).query(api.organization.search, { workspaceId, text });
  const manualOnly = { tasks: [{ publicId: "manual" }], notes: [], partial: false };
  const empty = { tasks: [], notes: [], partial: false };
  const mirrorOnly = { tasks: [{ publicId: "mirror" }], notes: [], partial: false };
  expect((await search(ownerId)).tasks.map(task => task.publicId).sort()).toEqual(["manual", "mirror"]);
  expect(await search(ownerId, "FIX-42")).toMatchObject(mirrorOnly);
  expect(await search(ownerId, "FIX-4")).toEqual(empty);
  expect(await search(readerId, "FIX-42")).toEqual(empty);
  await t.run(({ db }) => db.patch(fixture.managedLink, { label: "REN-71" }));
  expect(await search(ownerId, "FIX-42")).toEqual(empty);
  expect(await search(ownerId, "REN-71")).toMatchObject(mirrorOnly);
  expect(await search(readerId)).toMatchObject(manualOnly);
  await t.run(({ db }) => db.patch(fixture.managedLink, { removedAt: 100 }));
  expect(await search(ownerId, "REN-71")).toEqual(empty);
  await t.run(({ db }) => db.patch(fixture.managedLink, { removedAt: undefined }));
  await t.run(({ db }) => db.patch(connectionId, { grantedScopes: undefined }));
  expect(await search(ownerId)).toMatchObject(manualOnly);
  expect(await search(ownerId, "REN-71")).toEqual(empty);
  await t.run(({ db }) => db.patch(connectionId, { grantedScopes: ["read"], state: "disconnected" }));
  expect(await search(ownerId)).toMatchObject(manualOnly);
  expect(await search(ownerId, "REN-71")).toEqual(empty);
  for (const text of ["Calibrate", "housing"]) {
    expect(await search(ownerId, text)).toMatchObject({ tasks: [{ publicId: "mirror" }] });
  }
  await t.run(async ({ db }) => {
    await db.patch(connectionId, { state: "active" });
    await db.patch(workspaceId, { ownerId: readerId });
    await db.patch(fixture.ownerMembership, { role: "reader" });
    await db.patch(fixture.readerMembership, { role: "owner" });
  });
  expect(await search(readerId)).toMatchObject(manualOnly);
  expect(await search(ownerId)).toMatchObject(manualOnly);
  expect(await search(readerId, "REN-71")).toEqual(empty);
  expect(await search(ownerId, "REN-71")).toEqual(empty);
});

test("hidden managed links never set the search overflow flag", async () => {
  const t = organizationBackend();
  const ownerId = await t.run(({ db }) => db.insert("users", {}));
  const client = t.withIdentity({ subject: ownerId });
  const { _id: workspaceId } = await client.mutation(api.workspaces.ensurePersonal, {});
  await t.run(async ({ db }) => {
    for (let i = 0; i < 13; i++) {
      const taskId = await db.insert("tasks", taskRecord(workspaceId, "task-" + i));
      await db.insert("externalLinks", { workspaceId, taskId, publicId: "restored-" + i, provider: "linear",
        relationship: "managed_mirror", externalObjectId: "FIX-99", label: "HIDDEN-99", ...recordVersion });
      await db.insert("externalLinks", { workspaceId, taskId, publicId: "manual-" + i, provider: "linear",
        relationship: "reference", externalObjectId: "FIX-10", ...recordVersion });
    }
  });
  const search = (text: string) => client.query(api.organization.search, { workspaceId, text });
  expect(await search("FIX-99")).toEqual({ tasks: [], notes: [], partial: false });
  expect(await search("HIDDEN-99")).toEqual({ tasks: [], notes: [], partial: false });
  const visible = await search("FIX-10");
  expect(visible.tasks).toHaveLength(12);
  expect(visible.partial).toBe(true);
});

test("disconnected mirrors cannot hide a later manual reference or a current source with the same issue", async () => {
  const t = organizationBackend();
  const owner = await t.run(({ db }) => db.insert("users", {}));
  const reader = await t.run(({ db }) => db.insert("users", {}));
  const client = t.withIdentity({ subject: owner });
  const { _id: workspaceId } = await client.mutation(api.workspaces.ensurePersonal, {});
  const externalObjectId = "9e455f0f-21fa-425e-9d7b-c84046ee8780";
  const label = "DEV-8847";
  const addMirrors = (start: number, count: number, state: "active" | "disconnected") => t.run(async ({ db }) => {
    for (let i = start; i < start + count; i++) {
      const connectionId = await db.insert("integrationConnections", { workspaceId, userId: owner, provider: "linear",
        accountId: "fixture", publicId: "source-" + i, scopeIds: ["team"], requestedScopes: ["read"], grantedScopes: ["read"],
        state, ...recordVersion });
      if (state === "active") {
        const secretRef = await db.insert("integrationSecrets", { connectionId, revision: 1, iv: "fixture", sealed: "fixture" });
        await db.patch(connectionId, { secretRef });
      }
      const taskId = await db.insert("tasks", taskRecord(workspaceId, "task-" + i));
      await db.insert("externalLinks", { workspaceId, taskId, publicId: "mirror-" + i, provider: "linear",
        relationship: "managed_mirror", connectionId, externalObjectId, label, ...recordVersion });
    }
  });
  await addMirrors(0, 13, "disconnected");
  await addMirrors(13, 1, "active");
  await t.run(async ({ db }) => {
    await db.insert("memberships", { workspaceId, userId: reader, publicId: "reader", role: "reader", ...recordVersion });
    const manual = await db.insert("tasks", taskRecord(workspaceId, "manual"));
    await db.insert("externalLinks", { workspaceId, taskId: manual, publicId: "reference", provider: "url",
      relationship: "reference", externalObjectId, ...recordVersion });
    const legacy = await db.insert("tasks", taskRecord(workspaceId, "legacy"));
    await db.insert("externalLinks", { workspaceId, taskId: legacy, publicId: "legacy-mirror", provider: "outlook",
      relationship: "managed_mirror", externalObjectId, ...recordVersion });
  });
  const ownerByKey = await client.query(api.organization.search, { workspaceId, text: label });
  const ownerById = await client.query(api.organization.search, { workspaceId, text: externalObjectId });
  const readerById = await t.withIdentity({ subject: reader }).query(api.organization.search, { workspaceId, text: externalObjectId });
  expect.soft(ownerByKey).toMatchObject({ tasks: [{ publicId: "task-13" }], partial: false });
  expect.soft(ownerById.tasks.map(task => task.publicId).sort()).toEqual(["legacy", "manual", "task-13"]);
  expect.soft(readerById.tasks.map(task => task.publicId).sort()).toEqual(["legacy", "manual"]);
  expect(ownerById.partial || readerById.partial).toBe(false);

  await addMirrors(14, 12, "active");
  const crowded = await client.query(api.organization.search, { workspaceId, text: externalObjectId });
  expect(crowded.tasks).toHaveLength(12);
  expect(crowded.partial).toBe(true);
});

test("an entire batch of cross-workspace targets leaves room for a valid exact match", async () => {
  const t = organizationBackend();
  const owner = await t.run(({ db }) => db.insert("users", {}));
  const client = t.withIdentity({ subject: owner });
  const { _id: workspaceId } = await client.mutation(api.workspaces.ensurePersonal, {});
  const externalObjectId = "inert-external-id";
  await t.run(async ({ db }) => {
    const elsewhere = await db.insert("workspaces", { ownerId: owner, publicId: "other", name: "Other", ...recordVersion });
    for (let i = 0; i < 13; i++) {
      const taskId = await db.insert("tasks", taskRecord(elsewhere, "foreign-" + i));
      await db.insert("externalLinks", { workspaceId, taskId, publicId: "broken-" + i, provider: "url",
        relationship: "reference", externalObjectId, ...recordVersion });
    }
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "local"));
    await db.insert("externalLinks", { workspaceId, taskId, publicId: "valid", provider: "outlook",
      relationship: "managed_mirror", externalObjectId, ...recordVersion });
  });
  expect(await client.query(api.organization.search, { workspaceId, text: externalObjectId }))
    .toMatchObject({ tasks: [{ publicId: "local" }], notes: [], partial: false });
});
