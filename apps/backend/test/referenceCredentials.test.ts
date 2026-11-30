import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { referenceFields } from "../convex/model/referenceStore";
import schema from "../convex/schema";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

const base = "https://example.invalid/guide";
const ordinary = base + "?tab=details&sort=rank%20asc#part-2";
const signed = base + "?tab=details&X-Amz-Signature=fixture-value";
const fragment = base + "#access_token=fixture-value&view=details";

test.each([
  "?token=&TOKEN=fixture", "?%61ccess_token=fixture", "?X-Goog-Signature=fixture",
  "?sig=fixture", "?bearer=fixture", "?authorization=fixture", "?accessToken=fixture",
  "#?id_token=fixture", "#/view?api_key=fixture", "#tab=one&refresh_token=fixture",
])("rejects a recognized credential parameter in %s", suffix => {
  expect(() => referenceFields({ url: base + suffix })).toThrow(/INVALID_ARGUMENT/);
});

test.each([ordinary, base + "#signature", base + "?token=&token_count=3", base + "#q=example?token=word"])(
  "preserves ordinary navigation to %s", url => {
    expect(referenceFields({ url }).canonicalUrl).toBe(url);
  });

async function setup() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/agentReferences.ts": () => import("../convex/agentReferences"),
    "../convex/backups.ts": () => import("../convex/backups"),
  } });
  const tokenHash = "a".repeat(64);
  const { workspaceId, workspacePublicId, taskId, ownerId } = await t.run(async ({ db }) => {
    const ownerId = await db.insert("users", {});
    const { _id: workspaceId, publicId: workspacePublicId } = await ensurePersonalWorkspace(db, ownerId);
    const taskId = await db.insert("tasks", taskRecord(workspaceId, "task"));
    await db.insert("agentCredentials", { workspaceId, userId: ownerId, publicId: "agent",
      label: "Fixture", tokenHash, scopes: ["tasks:read", "tasks:write"],
      expiresAt: Date.now() + 60_000, ...recordVersion });
    return { workspaceId, workspacePublicId, taskId, ownerId };
  });
  const owner = t.withIdentity({ subject: ownerId });
  const insertReference = (publicId: string, canonicalUrl: string) => t.run(({ db }) =>
    db.insert("externalLinks", { workspaceId, taskId, publicId, canonicalUrl, label: canonicalUrl,
      relationship: "reference", provider: "url", ...recordVersion }));
  return { t, owner, workspaceId, taskId, insertReference, agent: { tokenHash, workspacePublicId, taskPublicId: "task" } };
}

test("manual add, edit and agent add reject affected URLs before recording the change", async () => {
  const { t, owner, workspaceId, taskId, agent, insertReference } = await setup();
  await insertReference("existing", ordinary);
  for (const command of [
    { kind: "link.add" as const, publicId: "new", url: signed },
    { kind: "link.edit" as const, publicId: "existing", url: fragment, expectedRevision: 1 },
  ]) {
    await expect(owner.mutation(api.links.apply, { workspaceId, taskId, command, operationId: crypto.randomUUID() }))
      .rejects.toThrow(/INVALID_ARGUMENT/);
  }
  await expect(t.mutation(internal.agentReferences.link, { ...agent, url: fragment, publicId: "agent-link",
    expectedRevision: 1, reason: "Attach reference", operationId: crypto.randomUUID() })).rejects.toThrow(/INVALID_ARGUMENT/);
  await t.run(async ({ db }) => {
    expect(await db.query("externalLinks").unique()).toMatchObject({ publicId: "existing", canonicalUrl: ordinary, revision: 1 });
    expect(await db.query("activityEvents").first()).toBeNull();
    expect(await db.query("operationReceipts").first()).toBeNull();
  });
});

test("agent pagination skips inherited affected rows and still reaches the ordinary link", async () => {
  const { t, agent, insertReference } = await setup();
  await insertReference("old", signed);
  await insertReference("ordinary", ordinary);
  const first = await t.query(internal.agentReferences.listLinks, { ...agent, limit: 1 });
  expect(first.items).toEqual([]);
  expect(first.nextCursor).toEqual(expect.any(String));
  const next = await t.query(internal.agentReferences.listLinks, { ...agent, limit: 1, cursor: first.nextCursor! });
  expect(next.items).toEqual([{ publicId: "ordinary", url: ordinary, label: ordinary, revision: 1, taskPublicId: "task" }]);
});

test("workspace export omits the inherited link and its label and round-trips unrelated data", async () => {
  const { owner, workspaceId, insertReference } = await setup();
  await insertReference("old", fragment);
  await insertReference("ordinary", ordinary);
  const { archive } = await owner.query(api.backups.exportWorkspace, { workspaceId });
  expect(archive).not.toContain("fixture-value");
  const payload = JSON.parse(archive).payload;
  expect(payload.externalLinks).toMatchObject([{ publicId: "ordinary", canonicalUrl: ordinary, label: ordinary }]);
  expect(payload.tasks).toMatchObject([{ publicId: "task" }]);
  const restored = await owner.mutation(api.backups.restoreWorkspace, { archive, operationId: crypto.randomUUID() });
  expect(await owner.query(api.backups.exportWorkspace, { workspaceId: restored.workspaceId })).toEqual({ archive });
});

test("v1 restore verifies the original checksum and skips an old signed link before insertion", async () => {
  const { t, owner, workspaceId, insertReference } = await setup();
  await insertReference("old", ordinary);
  await insertReference("keep", ordinary);
  // Export supplies v1 canonical key ordering. Changing these two string fields preserves the order.
  const { archive } = await owner.query(api.backups.exportWorkspace, { workspaceId });
  const envelope = JSON.parse(archive);
  const row = envelope.payload.externalLinks.find((link: { publicId: string }) => link.publicId === "old");
  row.canonicalUrl = signed;
  row.label = signed;
  const restore = (archive: string) => owner.mutation(api.backups.restoreWorkspace, { archive, operationId: crypto.randomUUID() });
  await expect(restore(JSON.stringify(envelope))).rejects.toThrow(/BACKUP_CHECKSUM/);
  const bytes = new TextEncoder().encode(JSON.stringify(envelope.payload));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  envelope.checksum = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  const restored = await restore(JSON.stringify(envelope));
  const links = await t.run(({ db }) => db.query("externalLinks").withIndex("by_workspace_public_id", q =>
    q.eq("workspaceId", restored.workspaceId)).collect());
  expect(links).toMatchObject([{ publicId: "keep", canonicalUrl: ordinary, label: ordinary }]);
});
