import { anyApi } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { providerTitleDigest } from "../convex/model/connectionPolicy";
import { recordVersion, taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{subject: string} | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

async function fixture() {
  const t = convexTest({ schema, modules: {
    "../convex/_generated/server.js": () => import("../convex/_generated/server"),
    "../convex/connections.ts": () => import("../convex/connections"),
  } });
  const [a, b] = await t.run(async ({ db }) => {
    const owner = async () => {
      const userId = await db.insert("users", {});
      return { userId, workspaceId: (await ensurePersonalWorkspace(db, userId))._id };
    };
    return [await owner(), await owner()] as const;
  });
  const owner = t.withIdentity({ subject: a.userId });
  const outsider = t.withIdentity({ subject: b.userId });
  const args = { workspaceId: a.workspaceId, operationId: crypto.randomUUID(), provider: "linear", accountId: "private-account",
    scopeIds: ["team-2", "team-1"], requestedScopes: ["read"] };
  const page = { workspaceId: a.workspaceId, paginationOpts: { numItems: 10, cursor: null } };
  return { t, a, b, owner, outsider, args, page };
}

test("only the owner can read the active automatic import pressure flag", async ({ onTestFinished }) => {
  const h = await fixture();
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", undefined);
  expect(await h.owner.query(anyApi.connections.list, h.page)).not.toHaveProperty("automaticImportsDeferred");
  vi.stubEnv("KLAXON_DEFER_AUTOMATIC_IMPORTS", "true");
  expect(await h.owner.query(anyApi.connections.list, h.page)).toMatchObject({ automaticImportsDeferred: true, page: [] });
  await expect(h.outsider.query(anyApi.connections.list, h.page)).rejects.toThrow();
});

test("consent records owner intent; reads and audit exclude account and resource identifiers", async () => {
  const h = await fixture();
  const receipt = await h.owner.mutation(anyApi.connections.consent, h.args);
  expect(receipt.revision).toBe(1);
  expect(await h.owner.mutation(anyApi.connections.consent, h.args)).toEqual(receipt);
  await expect(h.owner.mutation(anyApi.connections.consent, { ...h.args, operationId: crypto.randomUUID() })).rejects.toThrow(/CONNECTION_EXISTS/);
  await expect(h.owner.mutation(anyApi.connections.consent, { ...h.args, scopeIds: ["other"] })).rejects.toThrow(/OPERATION_ID_CONFLICT/);
  const row = await h.owner.query(anyApi.connections.get, { workspaceId: h.a.workspaceId, publicId: receipt.targetPublicId });
  expect(row).toMatchObject({ provider: "linear", state: "reauthorization_required", resourceCount: 2, requestedScopes: ["read"], grantedScopes: [] });
  const list = await h.owner.query(anyApi.connections.list, h.page);
  expect(list.page).toEqual([row]);
  const audit = await h.t.run(({ db }) => db.query("activityEvents").collect());
  expect(audit).toHaveLength(1);
  expect(JSON.stringify([list.page, audit])).not.toMatch(/private-account|team-1|team-2|secretRef/);
  await expect(h.outsider.query(anyApi.connections.list, h.page)).rejects.toThrow();
  await expect(h.outsider.mutation(anyApi.connections.consent, h.args)).rejects.toThrow();
  await expect(h.outsider.query(anyApi.connections.get, { workspaceId: h.b.workspaceId, publicId: receipt.targetPublicId })).rejects.toThrow();
  await expect(h.t.query(anyApi.connections.list, h.page)).rejects.toThrow();
});

test("the owner can inspect only the chosen connection's saved consent until disconnect", async () => {
  const h = await fixture();
  const receipt = await h.owner.mutation(anyApi.connections.consent, h.args);
  const target = { workspaceId: h.a.workspaceId, publicId: receipt.targetPublicId };
  const details = () => h.owner.query(anyApi.connections.consentDetails, target);
  const expected = { accountId: h.args.accountId, scopeIds: ["team-1", "team-2"], requestedScopes: ["read"], metadataPolicy: "minimal" };
  const connection = (await h.t.run(({ db }) => db.query("integrationConnections").unique()))!;
  await h.owner.mutation(anyApi.connections.consent, { ...h.args, operationId: crypto.randomUUID(),
    accountId: "other-account", scopeIds: ["other-team"] });
  expect(await details()).toEqual(expected);
  await expect(h.t.query(anyApi.connections.consentDetails, target)).rejects.toThrow(/UNAUTHENTICATED/);
  await expect(h.outsider.query(anyApi.connections.consentDetails, target)).rejects.toThrow(/WORKSPACE_UNAVAILABLE/);
  await expect(h.outsider.query(anyApi.connections.consentDetails, { ...target, workspaceId: h.b.workspaceId }))
    .rejects.toThrow(/CONNECTION_UNAVAILABLE/);
  await h.t.run(async ({ db }) => {
    const secretRef = await db.insert("integrationSecrets", { connectionId: connection._id, sealed: "sealed", iv: "iv", revision: 1 });
    await db.patch(connection._id, { secretRef, state: "active", grantedScopes: ["read"] });
  });
  expect(await details()).toEqual(expected);
  await h.owner.mutation(anyApi.connections.pause, { ...target, operationId: crypto.randomUUID(), expectedRevision: 1 });
  expect(await details()).toEqual(expected);
  await h.owner.mutation(anyApi.connections.disconnect, { ...target, operationId: crypto.randomUUID(), expectedRevision: 2 });
  expect(await details()).toBeNull();
});

test("unsupported or incomplete historical consent cannot disclose stored selectors", async () => {
  const h = await fixture();
  const base = { ...recordVersion, workspaceId: h.a.workspaceId, userId: h.a.userId, state: "active" as const,
    provider: "github" as const, accountId: "private-account", scopeIds: ["example/tools"],
    requestedScopes: ["pull_requests:read"], metadataPolicy: "minimal" as const };
  for (const invalid of [{ provider: "obsidian" as const }, { requestedScopes: undefined }, { metadataPolicy: undefined },
    { requestedScopes: ["write"] }, { metadataPolicy: "busy_only" as const }, { accountId: "*" },
    { scopeIds: ["not-a-repository"] }, { scopeIds: ["EXAMPLE/tools", "example/tools"] }]) {
    const publicId = crypto.randomUUID();
    await h.t.run(({ db }) => db.insert("integrationConnections", { ...base, ...invalid, publicId }));
    expect(await h.owner.query(anyApi.connections.consentDetails, { workspaceId: h.a.workspaceId, publicId })).toBeNull();
  }
});

test("invalid or write-capable consents and resource selections leave no rows", async () => {
  const h = await fixture();
  for (const change of [{ requestedScopes: ["read", "write"] }, { scopeIds: [] }, { scopeIds: ["*"] },
    { provider: "outlook", requestedScopes: ["Calendars.ReadWrite"] }, { provider: "github", requestedScopes: ["checks:read"] },
    { provider: "github", requestedScopes: ["pull_requests:read"], scopeIds: ["no-repository"] },
    { provider: "github", requestedScopes: ["pull_requests:read"], scopeIds: ["Example/Tools", "example/tools"] },
    { metadataPolicy: "busy_only" }, { accountId: "" }]) {
    await expect(h.owner.mutation(anyApi.connections.consent, { ...h.args, ...change })).rejects.toThrow();
  }
  expect((await h.owner.query(anyApi.connections.list, h.page)).page).toEqual([]);
  for (const [provider, requestedScopes, metadataPolicy] of [
    ["outlook", ["Calendars.ReadBasic"], "busy_only"], ["github", ["checks:read", "pull_requests:read"], "minimal"],
  ] as const) {
    const scopeIds = provider === "github" ? ["Example/Tools"] : ["calendar-1"];
    const result = await h.owner.mutation(anyApi.connections.consent, { ...h.args, operationId: crypto.randomUUID(),
      provider, requestedScopes, scopeIds });
    expect(await h.owner.query(anyApi.connections.get, { workspaceId: h.a.workspaceId, publicId: result.targetPublicId })).toMatchObject({ metadataPolicy });
  }
});

test("a successor can record separate consent without discovering the prior owner's account selection", async () => {
  const h = await fixture();
  const previous = await h.owner.mutation(anyApi.connections.consent, h.args);
  await h.t.run(async ({ db }) => {
    const membership = (await db.query("memberships").withIndex("by_workspace_user", q =>
      q.eq("workspaceId", h.a.workspaceId).eq("userId", h.a.userId)).unique())!;
    await db.patch(membership._id, { role: "reader" });
    await db.patch(h.a.workspaceId, { ownerId: h.b.userId });
    await db.insert("memberships", { ...recordVersion, publicId: "successor", workspaceId: h.a.workspaceId,
      userId: h.b.userId, role: "owner" });
  });
  expect((await h.outsider.query(anyApi.connections.list, h.page)).page).toEqual([]);
  const current = await h.outsider.mutation(anyApi.connections.consent, { ...h.args, operationId: crypto.randomUUID() });
  expect(current.targetPublicId).not.toBe(previous.targetPublicId);
  await expect(h.outsider.query(anyApi.connections.get, { workspaceId: h.a.workspaceId, publicId: previous.targetPublicId }))
    .rejects.toThrow(/CONNECTION_UNAVAILABLE/);
  const previousTarget = { workspaceId: h.a.workspaceId, publicId: previous.targetPublicId };
  await expect(h.outsider.query(anyApi.connections.consentDetails, previousTarget)).rejects.toThrow(/CONNECTION_UNAVAILABLE/);
  await expect(h.owner.query(anyApi.connections.consentDetails, previousTarget)).rejects.toThrow(/FORBIDDEN/);
});

test("a planner cannot configure workspace connections and an owner cannot read another actor's connection", async () => {
  const h = await fixture();
  await h.t.run(async ({ db }) => {
    await db.insert("memberships", { ...recordVersion, publicId: "planner", workspaceId: h.a.workspaceId, userId: h.b.userId, role: "planner" });
    await db.insert("integrationConnections", { ...recordVersion, publicId: "foreign-connection", workspaceId: h.a.workspaceId,
      provider: "linear", userId: h.b.userId, accountId: "foreign-account", scopeIds: [], state: "active" });
  });
  await expect(h.outsider.mutation(anyApi.connections.consent, h.args)).rejects.toThrow(/FORBIDDEN/);
  await expect(h.outsider.query(anyApi.connections.list, h.page)).rejects.toThrow(/FORBIDDEN/);
  expect((await h.owner.query(anyApi.connections.list, h.page)).page).toEqual([]);
  const target = { workspaceId: h.a.workspaceId, publicId: "foreign-connection" };
  await expect(h.owner.query(anyApi.connections.get, target)).rejects.toThrow(/CONNECTION_UNAVAILABLE/);
  await expect(h.owner.mutation(anyApi.connections.disconnect, { ...target, operationId: crypto.randomUUID(), expectedRevision: 1 }))
    .rejects.toThrow(/CONNECTION_UNAVAILABLE/);
});

test("pause, resume and terminal disconnect fence revisions; explicit purge is retryable and isolated", async () => {
  const h = await fixture();
  const created = await h.owner.mutation(anyApi.connections.consent, h.args);
  const target = { workspaceId: h.a.workspaceId, publicId: created.targetPublicId };
  const action = (expectedRevision: number) => ({ ...target, operationId: crypto.randomUUID(), expectedRevision });
  await expect(h.owner.mutation(anyApi.connections.resume, action(1))).rejects.toThrow();
  const { connectionId, otherId, taskId } = await h.t.run(async ({ db }) => {
    const row = (await db.query("integrationConnections").unique())!;
    const secretId = await db.insert("integrationSecrets", { connectionId: row._id, sealed: "synthetic", iv: "synthetic", revision: 1 });
    await db.patch(row._id, { state: "active", grantedScopes: ["read"], secretRef: secretId, revision: 2 });
    const otherId = await db.insert("integrationConnections", { ...recordVersion, publicId: "other", workspaceId: h.b.workspaceId,
      provider: "linear", userId: h.b.userId, accountId: "other", scopeIds: [], state: "active" });
    const taskId = await db.insert("tasks", taskRecord(h.a.workspaceId, "manual-task"));
    for (const [workspaceId, connectionId] of [[h.a.workspaceId, row._id], [h.b.workspaceId, otherId]] as const) {
      await db.insert("syncCheckpoints", { ...recordVersion, publicId: "stream", workspaceId, connectionId, stream: "issues", cursor: "private" });
      await db.insert("calendarEvents", { ...recordVersion, publicId: "event", workspaceId, connectionId, provider: "outlook",
        startAt: 1, endAt: 2, externalEventId: "private-event", timezone: "UTC", localDate: "2026-01-01", allDay: false,
        availability: "busy", title: "Imported title", lastSeenAt: 1 });
    }
    for (const relationship of ["managed_mirror", "reference"] as const) {
      await db.insert("externalLinks", { ...recordVersion, publicId: relationship, workspaceId: h.a.workspaceId, connectionId: row._id,
        taskId, relationship, provider: "linear", externalObjectId: "issue", cached: { title: "Imported data" }, canonicalUrl: "https://example.test/issue" });
    }
    return { connectionId: row._id, otherId, taskId };
  });
  await expect(h.owner.mutation(anyApi.connections.pause, action(1))).rejects.toThrow(/REVISION_CONFLICT/);
  await h.owner.mutation(anyApi.connections.pause, action(2));
  const secretRef = (await h.t.run(({ db }) => db.get(connectionId)))!.secretRef;
  await h.t.run(({ db }) => db.patch(connectionId, { secretRef: "mismatch" }));
  await expect(h.owner.mutation(anyApi.connections.resume, action(3))).rejects.toThrow(/CONNECTION_STATE_CONFLICT/);
  await h.t.run(({ db }) => db.patch(connectionId, { secretRef }));
  await h.owner.mutation(anyApi.connections.resume, action(3));
  const end = action(4);
  const stopped = await h.owner.mutation(anyApi.connections.disconnect, end);
  expect(await h.owner.mutation(anyApi.connections.disconnect, end)).toEqual(stopped);
  expect(await h.owner.query(anyApi.connections.get, target)).toMatchObject({ state: "disconnected", grantedScopes: [], revision: 5 });
  await expect(h.owner.mutation(anyApi.connections.resume, action(5))).rejects.toThrow();
  expect((await h.t.run(({ db }) => db.get(connectionId)))?.secretRef).toBeUndefined();
  const fresh = await h.owner.mutation(anyApi.connections.consent, { ...h.args, operationId: crypto.randomUUID() });
  expect(fresh.targetPublicId).not.toBe(created.targetPublicId);
  const purge = action(5);
  const purged = await h.owner.mutation(anyApi.connections.purgePage, purge);
  expect(await h.owner.mutation(anyApi.connections.purgePage, purge)).toEqual(purged);
  expect(await h.owner.query(anyApi.connections.get, target)).toMatchObject({ purgeComplete: true });
  await h.t.run(async ({ db }) => {
    expect((await db.query("syncCheckpoints").collect()).map(row => row.connectionId)).toEqual([otherId]);
    expect((await db.query("calendarEvents").collect()).map(row => row.connectionId)).toEqual([otherId]);
    expect(await db.query("integrationSecrets").first()).toBeNull();
    expect(await db.get(taskId)).toMatchObject({ revision: 1 });
    const ref = await db.query("externalLinks").unique();
    expect(ref).toMatchObject({ relationship: "reference", canonicalUrl: "https://example.test/issue", taskId });
    expect(ref?.connectionId).toBeUndefined();
    expect(ref?.cached).toBeUndefined();
  });
});

test("purge continues in bounded batches; replaying a lost response leaves the next batch untouched", async () => {
  const h = await fixture();
  const first = await h.owner.mutation(anyApi.connections.consent, h.args);
  const target = { workspaceId: h.a.workspaceId, publicId: first.targetPublicId };
  await h.t.run(async ({ db }) => {
    const row = (await db.query("integrationConnections").unique())!;
    for (let i = 0; i < 34; i++) await db.insert("syncCheckpoints", { ...recordVersion, publicId: "stream-" + i,
      workspaceId: row.workspaceId, connectionId: row._id, stream: "stream-" + i, cursor: "private" });
  });
  await h.owner.mutation(anyApi.connections.disconnect, { ...target, expectedRevision: 1, operationId: crypto.randomUUID() });
  const page = { ...target, operationId: crypto.randomUUID(), expectedRevision: 2 };
  const one = await h.owner.mutation(anyApi.connections.purgePage, page);
  expect(await h.owner.query(anyApi.connections.get, target)).toMatchObject({ purgeComplete: false, revision: 3 });
  expect(await h.owner.mutation(anyApi.connections.purgePage, page)).toEqual(one);
  expect(await h.t.run(({ db }) => db.query("syncCheckpoints").collect())).toHaveLength(2);
  await h.owner.mutation(anyApi.connections.purgePage, { ...target, operationId: crypto.randomUUID(), expectedRevision: 3 });
  expect(await h.owner.query(anyApi.connections.get, target)).toMatchObject({ purgeComplete: true, revision: 4 });
  expect(await h.t.run(({ db }) => db.query("syncCheckpoints").first())).toBeNull();
});

test("purging provider copies keeps personal task edits and removes sync watermarks", async () => {
  const h = await fixture();
  const consent = await h.owner.mutation(anyApi.connections.consent, h.args);
  const target = { workspaceId: h.a.workspaceId, publicId: consent.targetPublicId };
  const titles = ["Imported issue title", "My follow-up"];
  const ids = await h.t.run(async ({ db }) => {
    const row = (await db.query("integrationConnections").unique())!;
    const importedTaskTitleDigest = await providerTitleDigest(titles[0]);
    const result = [];
    for (const title of titles) {
      const taskId = await db.insert("tasks", taskRecord(row.workspaceId, crypto.randomUUID(), {
        title, plannedDate: "2026-11-27", source: { kind: "integration", connectionId: row._id } }));
      await db.insert("externalLinks", { ...recordVersion, publicId: crypto.randomUUID(), workspaceId: row.workspaceId,
        taskId, provider: "linear", connectionId: row._id, relationship: "managed_mirror", importedTaskTitleDigest });
      result.push(taskId);
    }
    await db.insert("linearIssueVersions", { workspaceId: row.workspaceId, connectionId: row._id,
      externalObjectId: "issue", sourceUpdatedAt: 1, disposition: "deleted" });
    return result;
  });
  await h.owner.mutation(anyApi.connections.disconnect, { ...target, expectedRevision: 1, operationId: crypto.randomUUID() });
  await h.owner.mutation(anyApi.connections.purgePage, { ...target, expectedRevision: 2, operationId: crypto.randomUUID() });
  await h.t.run(async ({ db }) => {
    for (const [index, id] of ids.entries()) expect(await db.get(id)).toMatchObject({
      title: index === 0 ? "Imported task" : titles[1], source: { kind: "manual" }, plannedDate: "2026-11-27", revision: 2 });
    expect(await db.query("linearIssueVersions").first()).toBeNull();
  });
});
