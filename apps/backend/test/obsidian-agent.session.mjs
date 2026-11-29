// Build apps/obsidian/build.mjs first. Run this file with node --test on Windows.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ConvexHttpClient } from "convex/browser";
import { withDesktopBackend } from "../../obsidian/desktop-loopback.mjs";
import { verifyDesktopNotes } from "../../obsidian/desktop-notes.mjs";
import { withLocalProvider } from "./provider.local.mjs";

const apiPort = 3374;
const title = "Synthetic Obsidian to MCP handoff";
const editedTitle = "Review the synthetic handoff in Obsidian";
const editReason = "Clarify the completed task for the next review";
const editorLabel = "Independent MCP editor";
const upcomingTitle = "Synthetic handoff due tomorrow";

async function verifyOpenNote(exe, siteUrl, workspacePublicId, bearer, before, editThroughMcp, revokePlugin) {
  const writes = [];
  const listResponses = [];
  // The pinned browser origin forwards only this plugin's list and completion requests.
  const forward = async (path, request) => {
    assert.ok(["/api/v1/tasks/list", "/api/v1/tasks/complete"].includes(path));
    assert.equal(request.headers.origin, "app://obsidian.md");
    const headers = { origin: request.headers.origin };
    for (const name of ["content-type", "authorization", "access-control-request-headers", "access-control-request-method"]) {
      if (request.headers[name]) headers[name] = request.headers[name];
    }
    if (request.method === "POST") assert.ok(headers.authorization === "Bearer " + bearer);
    const result = await fetch(siteUrl + path, { method: request.method, headers, body: request.body,
      redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (path.endsWith("/list") && request.method === "POST") listResponses.push(result.status);
    if (path.endsWith("/complete") && request.method === "POST") {
      const { publicId, expectedRevision, workspacePublicId } = JSON.parse(request.body);
      const receipt = await result.clone().json();
      writes.push({ workspacePublicId, publicId, expectedRevision, status: result.status,
        receiptId: receipt.publicId, revision: receipt.revision });
    }
    return result;
  };
  await withDesktopBackend({ fetch: forward }, async ({ origin, pin }) => {
    await verifyDesktopNotes(exe, async ({ page, openNote }) => {
      await page.evaluate(async token => {
        const app = window.app;
        // Exercise the installed plugin with its normal credential lookup, backed only by memory.
        Object.defineProperty(app, "secretStorage", { configurable: true, value: {
          listSecrets: () => ["fixture-writer"],
          getSecret: name => name === "fixture-writer" ? token : null,
        } });
        await app.vault.create("Today.md", "```klaxon-today\n```\n\n```klaxon-upcoming\n```");
        app.commands.executeCommandById("klaxon-today:connect");
      }, bearer);
      await page.getByLabel("Klaxon HTTPS origin").fill(origin);
      await page.getByLabel("Workspace public ID").fill(workspacePublicId);
      await page.getByLabel("Keychain entry").selectOption("fixture-writer");
      await page.getByLabel("Allow Complete and Reopen this session").check();
      await page.getByRole("button", { name: "Connect for this session" }).click();
      await openNote("Today.md");
      await page.evaluate(async () => {
        const leaf = window.app.workspace.activeLeaf;
        const view = leaf.getViewState();
        await leaf.setViewState({ ...view, state: { ...view.state, mode: "preview" } });
      });
      const row = page.locator(".workspace-leaf.mod-active .markdown-reading-view li").filter({ hasText: title });
      await row.getByRole("button", { name: "Complete", exact: true }).click();
      await row.getByRole("button", { name: "Reopen", exact: true }).waitFor();
      assert.deepEqual(writes, [{ workspacePublicId, publicId: before.publicId, expectedRevision: before.revision,
        status: 200, receiptId: before.publicId, revision: before.revision + 1 }]);
      await editThroughMcp(writes[0]);

      const note = page.locator(".workspace-leaf.mod-active .markdown-reading-view");
      const today = note.getByText("Planned today", { exact: true }).locator("..");
      const upcoming = note.getByText(/^Upcoming ·/).locator("..");
      await today.getByRole("button", { name: "Refresh", exact: true }).click();
      const renamed = note.getByRole("listitem").filter({ hasText: editedTitle });
      await renamed.getByText(editedTitle, { exact: true }).waitFor();
      await renamed.getByRole("button", { name: "Reopen", exact: true }).waitFor();
      assert.equal(await row.count(), 0);
      await upcoming.getByRole("listitem").filter({ hasText: upcomingTitle }).waitFor();
      await revokePlugin();
      const observed = listResponses.length;
      await today.getByRole("button", { name: "Refresh", exact: true }).click();
      for (const block of [today, upcoming]) {
        const status = block.getByRole("status");
        await status.filter({ hasText: /Access ended/ }).waitFor();
        assert.doesNotMatch(await status.textContent(), /Last refreshed/);
        assert.equal(await block.getByRole("listitem").count(), 0);
        assert.ok(await block.getByRole("button", { name: "Refresh", exact: true }).isDisabled());
      }
      assert.deepEqual(listResponses.slice(observed), [401]);
      assert.equal(writes.length, 1);
    }, pin);
  });
}

async function readTask(agent, publicId) {
  const result = await agent.callTool({ name: "get_task", arguments: { publicId } });
  assert.ok(!result.isError, "MCP get_task succeeded");
  const task = result.structuredContent;
  return { publicId: task.publicId, title: task.title, status: task.status, revision: task.revision };
}

async function renameThroughMcp(siteUrl, bearer, workspacePublicId, task) {
  const editor = new Client({ name: "obsidian-task-editor", version: "1.0.0" });
  try {
    await editor.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), {
      authProvider: { token: async () => bearer },
    }));
    const catalog = await editor.listTools();
    assert.ok(catalog.tools.some(tool => tool.name === "update_task"));
    assert.ok(!catalog.tools.some(tool => tool.name === "get_task"));
    const request = { name: "update_task", arguments: { publicId: task.publicId, expectedRevision: task.revision,
      operationId: randomUUID(), patch: { title: editedTitle }, reason: editReason } };
    const result = await editor.callTool(request);
    assert.ok(!result.isError, "MCP update_task succeeded");
    const receipt = result.structuredContent;
    assert.equal(receipt.workspacePublicId, workspacePublicId);
    assert.equal(receipt.publicId, task.publicId);
    assert.equal(receipt.revision, task.revision + 1);
    assert.match(receipt.activityEventPublicId, /^[a-f0-9]{64}$/);
    const replay = await editor.callTool(request);
    assert.ok(!replay.isError, "MCP update_task replay succeeded");
    assert.deepEqual(replay.structuredContent, receipt);
  } finally {
    await editor.close();
  }
}

test("the installed Obsidian plugin and independent MCP agents observe edits to the same task", { timeout: 240_000 }, async t => {
  const exe = process.env.KLAXON_TEST_OBSIDIAN_EXE;
  assert.ok(exe, "Set KLAXON_TEST_OBSIDIAN_EXE to the installed Windows Obsidian.exe");
  await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
    assert.equal(siteUrl, "http://127.0.0.1:" + (apiPort + 1));
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const account = { username: "obsidian-agent-" + randomUUID(), password: randomBytes(24).toString("hex") };
    await admin.function("auth:enrollWithUsernamePassword", undefined, account);
    const owner = new ConvexHttpClient(url, { logger: false });
    const login = await owner.mutation("auth:signInWithUsernamePassword", account);
    assert.equal(login.status, "complete");
    owner.setAuth(login.tokens.accessToken);
    try {
      const workspace = await owner.mutation("workspaces:ensurePersonal", {});
      const workspaceId = workspace._id;
      const publicId = randomUUID();
      await owner.mutation("tasks:apply", { workspaceId, operationId: randomUUID(), command: {
        kind: "task.create", publicId, title, status: "ready", plannedDate: new Date().toLocaleDateString("sv-SE"),
      } });
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      await owner.mutation("tasks:apply", { workspaceId, operationId: randomUUID(), command: {
        kind: "task.create", publicId: randomUUID(), title: upcomingTitle, status: "ready",
        plannedDate: tomorrow.toLocaleDateString("sv-SE"),
      } });
      const grants = [];
      async function issue(label, scopes) {
        const bearer = "klx_" + randomBytes(32).toString("hex");
        const credential = await owner.mutation("agentCredentials:issue", { label, scopes, workspaceId,
          expiresAt: Date.now() + 3_600_000, tokenHash: createHash("sha256").update(bearer).digest("hex") });
        grants.push(credential.publicId);
        assert.deepEqual(credential.scopes, scopes);
        return { bearer, publicId: credential.publicId };
      }
      try {
        const writer = await issue("Disposable Obsidian", ["tasks:read", "tasks:write"]);
        const reader = await issue("Independent MCP reader", ["tasks:read"]);
        const editor = await issue(editorLabel, ["tasks:write"]);
        assert.equal(new Set(grants).size, 3);
        const agent = new Client({ name: "obsidian-task-witness", version: "1.0.0" });
        try {
          await agent.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), {
            authProvider: { token: async () => reader.bearer },
          }));
          const catalog = await agent.listTools();
          assert.ok(catalog.tools.some(tool => tool.name === "get_task"));
          assert.ok(catalog.tools.every(tool => tool.annotations?.readOnlyHint === true));
          const before = await readTask(agent, publicId);
          assert.deepEqual(before, { publicId, title, status: "ready", revision: 1 });
          await verifyOpenNote(exe, siteUrl, workspace.publicId, writer.bearer, before, async completion => {
            const completed = await readTask(agent, publicId);
            assert.deepEqual(completed, { publicId: completion.receiptId, title, status: "done", revision: completion.revision });
            await renameThroughMcp(siteUrl, editor.bearer, workspace.publicId, completed);
          }, async () => {
            const retired = await owner.mutation("agentCredentials:revoke", { workspaceId, publicId: writer.publicId });
            assert.ok(retired.revokedAt);
          });
          assert.deepEqual(await readTask(agent, publicId), { publicId, title: editedTitle, status: "done", revision: 3 });
          const activity = await owner.query("activity:list", { workspaceId, paginationOpts: { cursor: null, numItems: 50 } });
          assert.ok(activity.isDone, "checked the entire synthetic workspace Activity history");
          const updates = activity.page.filter(event => event.targetPublicId === publicId && event.action === "task.update");
          assert.deepEqual(updates.map(({ actor, reason, origin, revision }) => ({ actor, reason, origin, revision })),
            [{ actor: "Agent - " + editorLabel, reason: editReason, origin: "mcp", revision: 3 }]);
          t.diagnostic(`Task ${publicId}: Obsidian completed r1 → r2, MCP renamed r2 → r3, and the open note showed the new title after Refresh. Exact replay returned the same receipt. Owner Activity showed one attributed task.update.`);
        } finally {
          await agent.close();
        }
      } finally {
        const results = await Promise.allSettled(grants.map(publicId =>
          owner.mutation("agentCredentials:revoke", { workspaceId, publicId })));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          assert.ok(result.value.revokedAt);
        }
      }
    } finally {
      owner.clearAuth();
      await owner.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
    }
  }, apiPort);
  t.diagnostic("Three grants revoked; owner signed out; disposable Obsidian vault, profile and Convex backend removed.");
});
