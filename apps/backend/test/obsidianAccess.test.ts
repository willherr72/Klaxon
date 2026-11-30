import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { ensurePersonalWorkspace } from "../convex/model/access";
import { hashAgentToken } from "../convex/model/agentCredentials";
import schema from "../convex/schema";
import { taskRecord } from "./fixtures";

vi.mock("@convex-dev/auth/server", () => ({
  getAuthUserId: async (ctx: { auth: { getUserIdentity(): Promise<{ subject: string } | null> } }) =>
    (await ctx.auth.getUserIdentity())?.subject ?? null,
}));

function fixture() {
  return convexTest({ schema, modules: {
    "../convex/_generated/server.ts": () => import("../convex/_generated/server"),
    "../convex/agentCredentials.ts": () => import("../convex/agentCredentials"),
    "../convex/agentTasks.ts": () => import("../convex/agentTasks"),
    "../convex/agentTaskActions.ts": () => import("../convex/agentTaskActions"),
    "../convex/obsidianCapture.ts": () => import("../convex/obsidianCapture"),
    "../convex/backups.ts": () => import("../convex/backups"),
    "../convex/links.ts": () => import("../convex/links"),
    "../convex/http.ts": () => import("../convex/http"),
  } });
}

const listPath = "/api/v1/tasks/list";
const origin = "app://obsidian.md";

test("capturing selected text permits a revision-checked note rename and leaves the task intact after unlinking", async () => {
  const t = fixture();
  const { user, workspace } = await t.run(async ({ db }) => {
    const user = await db.insert("users", {});
    return { user, workspace: await ensurePersonalWorkspace(db, user) };
  });
  const owner = t.withIdentity({ subject: user });
  const token = "klx_" + "d".repeat(64);
  const workspaceId = workspace._id;
  await owner.mutation(api.agentCredentials.issue, { workspaceId, label: "Capture", scopes: ["tasks:write"],
    expiresAt: Date.now() + 3_600_000, tokenHash: await hashAgentToken(token) });
  const path = "/api/v1/obsidian/capture";
  const preflight = await t.fetch(path, { method: "OPTIONS", headers: { origin,
    "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
  expect(preflight.status).toBe(204);
  const fields = { publicId: crypto.randomUUID(), operationId: crypto.randomUUID(), workspacePublicId: workspace.publicId,
    title: "Inspect motor", vaultAlias: "Workshop", notePath: "Planning/First café.md" };
  const post = (extra = {}) => t.fetch(path, { method: "POST", headers: { origin, authorization: "Bearer " + token,
    "content-type": "application/json" }, body: JSON.stringify({ ...fields, ...extra }) });
  expect((await post({ body: "Unselected note content" })).status).toBe(400);
  const created = await post();
  expect(created.status).toBe(200);
  expect(created.headers.get("access-control-allow-origin")).toBe("*");
  expect(await (await post()).json()).toEqual(await created.json());
  const tasks = () => t.run(({ db }) => db.query("tasks").collect());
  const [task] = await tasks();
  const scope = { workspaceId, taskId: task!._id };
  const list = () => owner.query(api.links.list, { ...scope, paginationOpts: { cursor: null, numItems: 10 } });
  const { page } = await list();
  expect(page).toMatchObject([{ provider: "obsidian", editable: true,
    canonicalUrl: "obsidian://open?vault=Workshop&file=Planning%2FFirst%20caf%C3%A9.md" }]);
  const publicId = page[0]!.publicId;
  const renamed = { kind: "link.edit" as const, expectedRevision: 1, publicId,
    url: "obsidian://open?vault=Workshop&file=Planning%2FRenamed.md" };
  const edit = () => owner.mutation(api.links.apply, { ...scope, operationId: crypto.randomUUID(), command: renamed });
  await edit();
  await expect(edit()).rejects.toThrow(/REVISION_CONFLICT/);
  expect((await list()).page).toMatchObject([{ provider: "obsidian", canonicalUrl: renamed.url, revision: 2 }]);
  const { archive } = await owner.query(api.backups.exportWorkspace, { workspaceId });
  expect(JSON.parse(archive).payload.externalLinks).toMatchObject([{ taskId: fields.publicId,
    provider: "obsidian", canonicalUrl: renamed.url }]);
  const restored = await owner.mutation(api.backups.restoreWorkspace, { archive, operationId: crypto.randomUUID() });
  expect((await owner.query(api.backups.exportWorkspace, { workspaceId: restored.workspaceId })).archive).toBe(archive);
  await owner.mutation(api.links.apply, { ...scope, operationId: crypto.randomUUID(),
    command: { kind: "link.remove", publicId, expectedRevision: 2 } });
  expect((await list()).page).toEqual([]);
  expect((await tasks()).filter(row => row.workspaceId === workspaceId)).toEqual([task]);
});

test("the plugin's list and explicit status actions advertise cross-origin bearer POSTs", async () => {
  const t = fixture();
  const preflight = (method: string, headers: string, path = listPath) => t.fetch(path, {
    method: "OPTIONS", headers: { origin, "access-control-request-method": method, "access-control-request-headers": headers },
  });
  const ok = await preflight("POST", "content-type, Authorization");
  expect(ok.status).toBe(204);
  expect(ok.headers.get("access-control-allow-origin")).toBe("*");
  expect(ok.headers.get("access-control-allow-methods")).toBe("POST");
  expect(ok.headers.get("access-control-allow-headers")?.toLowerCase()).toBe("authorization, content-type");
  expect(ok.headers.has("access-control-allow-credentials")).toBe(false);
  for (const action of ["complete", "reopen"]) {
    const statusPreflight = await preflight("POST", "authorization,content-type", "/api/v1/tasks/" + action);
    expect(statusPreflight.status).toBe(204);
    expect(statusPreflight.headers.has("access-control-allow-credentials")).toBe(false);
  }
  for (const rejected of [await preflight("PATCH", "authorization"), await preflight("POST", "authorization, x-other"),
    await preflight("POST", "authorization, content-type", listPath + "?test=1")]) {
    expect(rejected.ok).toBe(false);
    expect(rejected.headers.has("access-control-allow-origin")).toBe(false);
  }
  const mutation = await t.fetch("/api/v1/tasks/update", { method: "POST", headers: { origin } });
  expect(mutation.headers.has("access-control-allow-origin")).toBe(false);
});

test("browser status actions enforce write scope, replay and the current task revision", async () => {
  const t = fixture();
  const { user, workspace } = await t.run(async ({ db }) => {
    const user = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, user);
    await db.insert("tasks", taskRecord(workspace._id, "selection"));
    return { user, workspace };
  });
  const owner = t.withIdentity({ subject: user });
  const reader = "klx_" + "b".repeat(64);
  const writer = "klx_" + "c".repeat(64);
  for (const [token, scope] of [[reader, "tasks:read"], [writer, "tasks:write"]] as const) {
    await owner.mutation(api.agentCredentials.issue, { workspaceId: workspace._id, label: scope,
      scopes: [scope], tokenHash: await hashAgentToken(token), expiresAt: Date.now() + 3_600_000 });
  }
  const apply = async (action: string, token: string, expectedRevision: number, operationId = crypto.randomUUID()) => {
    const response = await t.fetch("/api/v1/tasks/" + action, { method: "POST",
      headers: { origin, authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ publicId: "selection", workspacePublicId: workspace.publicId, expectedRevision, operationId,
        reason: "Owner selected the task action in Obsidian" }) });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    return { status: response.status, body: await response.json() };
  };
  expect(await apply("complete", reader, 1)).toMatchObject({ status: 403 });
  const operationId = crypto.randomUUID();
  const completed = await apply("complete", writer, 1, operationId);
  expect(completed).toMatchObject({ status: 200, body: { publicId: "selection", revision: 2 } });
  expect(await apply("complete", writer, 1, operationId)).toEqual(completed);
  expect(await apply("reopen", writer, 1)).toMatchObject({ status: 409, body: { error: { code: "REVISION_CONFLICT", currentRevision: 2 } } });
  expect(await apply("reopen", writer, 2)).toMatchObject({ status: 200, body: { revision: 3 } });
  const tasks = await t.run(({ db }) => db.query("tasks").collect());
  expect(tasks).toMatchObject([{ publicId: "selection", status: "ready", revision: 3 }]);
});

test("the Today block can read its planned date and detect revocation across origins", async () => {
  const t = fixture();
  const { user, workspace } = await t.run(async ({ db }) => {
    const user = await db.insert("users", {});
    const workspace = await ensurePersonalWorkspace(db, user);
    for (const [id, date] of [["this-day", "2026-11-26"], ["tomorrow", "2026-11-27"]]) {
      await db.insert("tasks", { ...taskRecord(workspace._id, id), plannedDate: date });
    }
    return { user, workspace };
  });
  const owner = t.withIdentity({ subject: user });
  const bearer = "klx_" + "a".repeat(64);
  const grant = await owner.mutation(api.agentCredentials.issue, { workspaceId: workspace._id, label: "Obsidian Today",
    expiresAt: Date.now() + 3_600_000, scopes: ["tasks:read"], tokenHash: await hashAgentToken(bearer) });
  const read = (headers: Record<string, string>) => t.fetch(listPath, {
    method: "POST", headers: { origin, "content-type": "application/json", ...headers },
    body: JSON.stringify({ workspacePublicId: workspace.publicId, filter: { kind: "planned", from: "2026-11-26", until: "2026-11-27" }, limit: 50 }),
  });
  const authorized = { authorization: "Bearer " + bearer };
  const response = await read(authorized);
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  expect((await response.json()).items).toMatchObject([{ publicId: "this-day" }]);
  await owner.mutation(api.agentCredentials.revoke, { workspaceId: workspace._id, publicId: grant.publicId });
  for (const response of [await read(authorized), await read({ cookie: "session=synthetic" })]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});
