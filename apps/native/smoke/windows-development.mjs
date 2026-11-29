import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const { Client, StreamableHTTPClientTransport } = createRequire(new URL("../../backend/package.json", import.meta.url))("@modelcontextprotocol/client");

async function withAvailableFixture(action) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      return await withLocalProvider(action);
    } catch (error) {
      if (error.message !== "Provider fixture ports 3230 or 3231 are in use" || Date.now() >= deadline) throw error;
      await delay(2_000);
    }
  }
}

async function exercisePalette(page, taskLink, title) {
  const palette = page.getByRole("dialog", { name: "Search and commands" });
  const search = palette.getByRole("searchbox", { name: "Search workspace" });
  const taskUrl = await taskLink.evaluate(link => link.href);
  const inboxUrl = page.url();
  await taskLink.focus();
  await page.keyboard.press("Control+k");
  await search.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "hidden" });
  await taskLink.and(page.locator(":focus")).waitFor();
  assert.equal(page.url(), inboxUrl);

  await page.keyboard.press("Control+k");
  await search.and(page.locator(":focus")).waitFor();
  await page.keyboard.type(title);
  const result = palette.getByRole("button", { name: title, exact: true });
  await result.waitFor();
  await page.keyboard.press("Tab");
  await result.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Enter");
  await page.waitForURL(taskUrl);
  await palette.waitFor({ state: "hidden" });
  const editor = page.getByRole("textbox", { name: "Title", exact: true });
  assert.equal(await editor.inputValue(), title);
  const draft = title + " (unsaved)";
  await editor.fill(draft);
  const closeTask = page.getByRole("button", { name: "Close task", exact: true });
  await closeTask.press("Enter");
  const confirmation = page.getByRole("dialog", { name: "Close task details?" });
  const cancel = confirmation.getByRole("button", { name: "Cancel", exact: true });
  await cancel.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Control+k");
  assert.ok(!await palette.isVisible());
  assert.ok(await cancel.and(page.locator(":focus")).isVisible());
  await page.keyboard.press("Escape");
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), draft);
  await closeTask.press("Enter");
  await confirmation.getByRole("button", { name: "Discard and close" }).press("Enter");
  await page.waitForURL(inboxUrl);
}

async function withOwnerWorkspace(url, username, password, action) {
  const control = new ConvexHttpClient(url, { logger: false });
  const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
  assert.ok(login.status === "complete", "Expected the synthetic control session");
  try {
    control.setAuth(login.tokens.accessToken);
    const workspace = await control.mutation("workspaces:ensurePersonal", {});
    return await action(control, workspace);
  } finally {
    await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
  }
}

async function verifyMcpEdit(page, siteUrl, control, workspace, publicId, originalTitle) {
  const workspaceId = workspace._id;
  const title = "MCP revised the completed Windows task";
  const reason = "Record the result of the Windows review";
  const label = "Windows review editor";
  const before = await control.query("tasks:get", { workspaceId, publicId });
  assert.equal(before.title, originalTitle);
  assert.equal(before.status, "done");
  const field = page.getByRole("textbox", { name: "Title", exact: true });
  assert.equal(await field.inputValue(), originalTitle);
  const originalDocument = await page.evaluateHandle(() => document);
  const bearer = "klx_" + randomBytes(32).toString("hex");
  const grant = await control.mutation("agentCredentials:issue", { workspaceId, label, scopes: ["tasks:write"],
    expiresAt: Date.now() + 3_600_000, tokenHash: createHash("sha256").update(bearer).digest("hex") });
  try {
    assert.deepEqual(grant.scopes, ["tasks:write"]);
    const agent = new Client({ name: "windows-planner-editor", version: "1.0.0" });
    try {
      await agent.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), {
        authProvider: { token: async () => bearer },
      }));
      const result = await agent.callTool({ name: "update_task", arguments: { publicId, operationId: randomUUID(),
        expectedRevision: before.revision, patch: { title }, reason } });
      assert.ok(!result.isError, "MCP update_task succeeded");
      const receipt = result.structuredContent;
      assert.equal(receipt.workspacePublicId, workspace.publicId);
      assert.equal(receipt.publicId, publicId);
      assert.equal(receipt.revision, before.revision + 1);
      await page.waitForFunction(({ field, title }) => field.isConnected && field.value === title,
        { field: await field.elementHandle(), title });
      assert.ok(await originalDocument.evaluate(original => document === original));
      assert.equal(new URL(page.url()).hash, "#/tasks/" + publicId);
      const after = await control.query("tasks:get", { workspaceId, publicId });
      assert.equal(after._id, before._id);
      assert.equal(after.title, title);
      assert.equal(after.revision, receipt.revision);
      const events = await control.query("activity:list", { workspaceId, paginationOpts: { cursor: null, numItems: 50 } });
      assert.ok(events.isDone);
      const changes = events.page.filter(event => event.targetPublicId === publicId && event.origin === "mcp");
      assert.deepEqual(changes.map(({ actor, action, reason, revision }) => ({ actor, action, reason, revision })),
        [{ actor: "Agent - " + label, action: "task.update", reason, revision: receipt.revision }]);
      return receipt;
    } finally {
      await agent.close();
    }
  } finally {
    const revoked = await control.mutation("agentCredentials:revoke", { workspaceId, publicId: grant.publicId });
    assert.ok(revoked.revokedAt);
    await originalDocument.dispose();
  }
}

test("Windows Development planner handles keyboard search, cold task links and a live MCP edit", { timeout: 360_000 }, async t => {
  const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe");
  await access(exe);
  await withAvailableFixture(async ({ url, siteUrl, adminKey }) => {
    const admin = new ConvexHttpClient(url, { logger: false });
    admin.setAdminAuth(adminKey);
    const username = "p6-" + randomUUID();
    const password = randomBytes(24).toString("base64url");
    const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
      .catch(() => { throw new Error("Synthetic enrollment failed"); });
    const publicWorkspaceId = (_, workspace) => workspace.publicId;
    const workspace = await withOwnerWorkspace(url, username, password, publicWorkspaceId);
    const otherUser = "p6-" + randomUUID();
    await admin.function("auth:enrollWithUsernamePassword", undefined, { username: otherUser, password });
    const otherWorkspace = await withOwnerWorkspace(url, otherUser, password, publicWorkspaceId);
    assert.notEqual(otherWorkspace, workspace);
    const root = await mkdtemp(join(tmpdir(), "klaxon-v2-development-"));
    const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
    const slot = join(root, runName);
    const profile = join(root, "WebView2");
    const capture = { runName, hosts: new Set(), browsers: new Set() };
    const env = {
      TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
      KLAXON_P0_LOCAL_OWNER_ID: owner,
    };
    const title = "Synthetic planner task";
    const edited = "Synthetic planner task revised";
    let taskId;
    async function expectToday(page) {
      // The real Today query has returned the saved task in this account.
      await page.getByRole("button", { name: edited, exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(new URL(page.url()).hash, "#/today");
      assert.equal(await page.getByRole("heading", { name: "Task details", exact: true }).count(), 0);
    }
    async function noWebCredentials(page) {
      assert.ok(await page.evaluate(async () =>
        Object.entries(localStorage).every(([key, value]) =>
          key === "klaxon.planner.theme" && ["system", "light", "dark"].includes(value))
        && sessionStorage.length === 0 && !document.cookie
        && (await indexedDB.databases()).length === 0 && (await caches.keys()).length === 0
      ), "Expected empty browser credential stores");
    }
    try {
      await mkdir(slot);
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await page.getByLabel("New task title").fill(title);
        await page.getByRole("button", { name: "Add task", exact: true }).click();
        await page.getByRole("button", { name: "Edit " + title, exact: true }).click();
        const editor = page.getByLabel("Task title", { exact: true });
        await editor.fill(edited);
        await page.keyboard.press("Control+k");
        assert.ok(!await page.getByRole("dialog", { name: "Search and commands" }).isVisible());
        assert.ok(await editor.and(page.locator(":focus")).isVisible(), "Expected focus to stay in the title editor");
        assert.equal(await editor.inputValue(), edited);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        const link = page.getByRole("link", { name: edited, exact: true });
        taskId = await link.getAttribute("data-task-link");
        assert.ok(taskId);
        await exercisePalette(page, link, edited);
        await noWebCredentials(page);
      }, capture, { ...env, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password });

      const protectedSlot = await readFile(join(slot, "packaged.bin"));
      assert.ok(protectedSlot.length > 0 && !protectedSlot.includes(Buffer.from(owner)), "Expected protected session slot");
      const relaunchEnv = { ...env, KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined };
      const sessionCount = async () =>
        (await admin.function("public:listSessions", "auth", { userId: owner })).length;
      const uri = `klaxon-dev://task/${workspace}/${taskId}`;
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(15_000);
        await page.getByRole("heading", { name: "Task details", exact: true }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/tasks/" + taskId);
        assert.equal(await page.getByRole("textbox", { name: "Title", exact: true }).inputValue(), edited);
        await page.getByRole("button", { name: "Close task", exact: true }).click();
        await page.waitForURL("**/#/today");
        await page.reload();
        await expectToday(page);
        await noWebCredentials(page);
        const rotatedSlot = await readFile(join(slot, "packaged.bin"));
        assert.ok(!protectedSlot.equals(rotatedSlot), "Expected a refreshed protected session after relaunch");
        assert.equal(await sessionCount(), 1);
      }, capture, relaunchEnv, [uri]);
      for (const invalid of [`klaxon-dev://task/${otherWorkspace}/${taskId}`, uri + "/extra"]) {
        await withWindowsHost(exe, profile, async page => {
          await expectToday(page);
        }, capture, relaunchEnv, [invalid]);
      }
      const missingId = randomUUID();
      await withWindowsHost(exe, profile, async page => {
        await page.getByText("This task is no longer available.", { exact: true }).waitFor({ timeout: 15_000 });
        assert.equal(new URL(page.url()).hash, "#/tasks/" + missingId);
        assert.equal(await page.getByRole("textbox", { name: "Title", exact: true }).count(), 0);
        await page.getByRole("button", { name: "Close task", exact: true }).press("Enter");
        await expectToday(page);
      }, capture, relaunchEnv, [`klaxon-dev://task/${workspace}/${missingId}`]);
      await withWindowsHost(exe, profile, async page => {
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      }, capture, relaunchEnv);
      assert.equal(await sessionCount(), 0);
      await assert.rejects(access(join(slot, "packaged.bin")), { code: "ENOENT" });
      await withWindowsHost(exe, profile, async page => {
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 15_000 });
        assert.equal(await page.getByRole("link", { name: "Inbox", exact: true }).count(), 0);
        assert.equal(await sessionCount(), 0);
        await noWebCredentials(page);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expectToday(page);
        await page.getByRole("button", { name: edited, exact: true }).press("Enter");
        const detail = page.getByRole("region", { name: "Task details" });
        await detail.getByRole("button", { name: "Complete task", exact: true, disabled: false }).waitFor();
        await detail.and(page.locator(":focus")).waitFor();
        await page.keyboard.press("Control+Enter");
        await detail.getByText("Task completed.", { exact: true }).waitFor();
        await detail.getByRole("button", { name: "Reopen task", exact: true }).waitFor();
        assert.equal(new URL(page.url()).hash, "#/tasks/" + taskId);
        const receipt = await withOwnerWorkspace(url, username, password, (control, workspace) =>
          verifyMcpEdit(page, siteUrl, control, workspace, taskId, edited));
        t.diagnostic(`Task ${taskId} renamed through MCP at revision ${receipt.revision}. The open Windows document received the title and owner Activity showed one attributed change.`);
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      }, capture, { ...env, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password }, [uri]);
      assert.equal(await sessionCount(), 0);
      assert.equal(capture.hosts.size, 7);
      assert.equal(capture.browsers.size, 7);
    } finally {
      await rm(root, { recursive: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
