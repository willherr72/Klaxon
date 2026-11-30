import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import schema from "../convex/schema";
import { insertWorkspace, recordVersion, taskRecord } from "./fixtures";

const writer = "a".repeat(64);
const reader = "b".repeat(64);
const input = {
  publicId: "dce26acd-2cc7-4f26-bca4-72b9f6228114",
  operationId: "c0a23abd-76f1-420e-a039-8e3c336cb61e",
  title: "Review the checklist",
  vaultAlias: "Work Notes",
  notePath: "Projects/Launch.md",
  workspacePublicId: "work",
  tokenHash: writer,
};

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/obsidianCapture.ts": () => import("../convex/obsidianCapture"),
  } });
  const { workspaceId, writerId } = await t.run(async ({ db }) => {
    const workspaceId = await insertWorkspace(db, "work");
    const workspace = (await db.get("workspaces", workspaceId))!;
    await insertWorkspace(db, "other");
    await db.insert("memberships", { workspaceId, userId: workspace.ownerId, role: "owner",
      publicId: "owner", ...recordVersion });
    const grant = { workspaceId, userId: workspace.ownerId, expiresAt: Date.now() + 60_000, ...recordVersion };
    const writerId = await db.insert("agentCredentials", { ...grant, publicId: "writer", label: "Writer",
      tokenHash: writer, scopes: ["tasks:write"] });
    await db.insert("agentCredentials", { ...grant, publicId: "reader", label: "Reader",
      tokenHash: reader, scopes: ["tasks:read"] });
    return { workspaceId, writerId };
  });
  const create = (patch: Partial<typeof input> = {}) => t.mutation(anyApi.obsidianCapture.create, { ...input, ...patch });
  const records = () => t.run(async ({ db }) => ({
    tasks: await db.query("tasks").collect(),
    links: await db.query("externalLinks").collect(),
    receipts: await db.query("operationReceipts").collect(),
    events: await db.query("activityEvents").collect(),
  }));
  return { t, workspaceId, writerId, create, records };
}

test("captures selected text as one inbox task with one Obsidian source across replays", async () => {
  const { t, create, records, writerId, workspaceId } = await setup();
  const receipt = await create();
  expect(receipt).toEqual({ workspacePublicId: "work", publicId: input.publicId, revision: 1,
    activityEventPublicId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await create()).toEqual(receipt);
  await expect(create({ notePath: "Projects/Other.md" })).rejects.toThrow("OPERATION_ID_CONFLICT");
  await expect(t.mutation(anyApi.agentTasks.create, {
    workspacePublicId: input.workspacePublicId, tokenHash: writer, publicId: input.publicId,
    operationId: input.operationId, reason: "Captured selected text from Obsidian", task: { title: input.title, status: "inbox" },
  })).rejects.toThrow("OPERATION_ID_CONFLICT");
  const { tasks, links, receipts, events } = await records();
  expect(tasks).toMatchObject([{ title: input.title, status: "inbox", publicId: input.publicId, workspaceId }]);
  expect(links).toMatchObject([{ taskId: tasks[0]._id, workspaceId, relationship: "reference", provider: "obsidian",
    canonicalUrl: "obsidian://open?vault=Work%20Notes&file=Projects%2FLaunch.md", revision: 1 }]);
  expect(receipts).toHaveLength(1);
  expect(events).toMatchObject([{ publicId: receipt.activityEventPublicId, target: { kind: "task", id: tasks[0]._id },
    actor: { kind: "agent", credentialId: writerId }, action: "task.create", origin: "api", undoEligible: false }]);
});

test("rolls back the task and ledger if the source link ID collides", async () => {
  const { t, create, records, workspaceId } = await setup();
  const linkId = await t.run(async ({ db }) => {
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "existing"));
    return db.insert("externalLinks", { ...recordVersion, workspaceId, taskId, publicId: input.publicId,
      provider: "url", canonicalUrl: "https://example.com/", relationship: "reference" });
  });
  await expect(create()).rejects.toThrow("ALREADY_EXISTS");
  const { tasks, links, receipts, events } = await records();
  expect(tasks).toMatchObject([{ publicId: "existing" }]);
  expect(links).toMatchObject([{ _id: linkId }]);
  expect(receipts).toHaveLength(0);
  expect(events).toHaveLength(0);
  await t.run(({ db }) => db.delete("externalLinks", linkId));
  expect(await create()).toMatchObject({ publicId: input.publicId });
});

test("requires a current same-workspace write grant even for receipt replay", async () => {
  const { t, create, records, writerId } = await setup();
  await expect(create({ tokenHash: reader })).rejects.toThrow("FORBIDDEN");
  await expect(create({ workspacePublicId: "other" })).rejects.toThrow("AGENT_UNAUTHORIZED");
  expect(await records()).toEqual({ tasks: [], links: [], receipts: [], events: [] });
  await create();
  await t.run(({ db }) => db.patch("agentCredentials", writerId, { revokedAt: Date.now() }));
  await expect(create()).rejects.toThrow("AGENT_UNAUTHORIZED");
});
