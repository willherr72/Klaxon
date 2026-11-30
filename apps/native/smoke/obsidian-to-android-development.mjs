// Build apps/obsidian/build.mjs first. Set KLAXON_TEST_OBSIDIAN_EXE and KLAXON_ANDROID_FIXTURE_JAVA.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withDesktopBackend } from "../../obsidian/desktop-loopback.mjs";
import { verifyDesktopNotes } from "../../obsidian/desktop-notes.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { withEmulator } from "./android-emulator.mjs";
import { withForegroundPlanner, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const { Client, StreamableHTTPClientTransport } = createRequire(new URL("../../backend/package.json", import.meta.url))("@modelcontextprotocol/client");
const title = "Synthetic Obsidian handoff";
const editedTitle = "Review the synthetic mobile handoff";
const editorLabel = "Independent mobile handoff editor";
const editReason = "Clarify the completed task for mobile review";

// Test-only TLS bridge from the disposable Obsidian origin to this fixture's registered HTTP actions.
// Forward only the two plugin routes and the headers needed by the real preflight and bearer checks.
function desktopBridge(siteUrl) {
  assert.equal(siteUrl, "http://127.0.0.1:3231");
  return { async fetch(path, request) {
    assert.ok(["/api/v1/tasks/list", "/api/v1/tasks/complete"].includes(path));
    assert.equal(request.headers.origin, "app://obsidian.md");
    const headers = { origin: request.headers.origin };
    for (const header of ["authorization", "content-type", "access-control-request-headers", "access-control-request-method"]) {
      if (request.headers[header]) headers[header] = request.headers[header];
    }
    return fetch(siteUrl + path, { method: request.method, headers, body: request.body,
      redirect: "error", signal: AbortSignal.timeout(10_000) });
  } };
}

async function completeOnDesktop(exe, siteUrl, bearer, workspacePublicId, observeOnAndroid) {
  await withDesktopBackend(desktopBridge(siteUrl), async ({ origin, pin }) => {
    await verifyDesktopNotes(exe, async ({ page, openNote }) => {
      await page.evaluate(async secret => {
        await window.app.vault.create("Today.md", "```klaxon-today\n```");
        Object.defineProperty(window.app, "secretStorage", { configurable: true, value: {
          listSecrets: () => ["klaxon-fixture"],
          getSecret: name => name === "klaxon-fixture" ? secret : null,
        } });
        window.app.commands.executeCommandById("klaxon-today:connect");
      }, bearer);
      await page.getByLabel("Klaxon HTTPS origin").fill(origin);
      await page.getByLabel("Workspace public ID").fill(workspacePublicId);
      await page.getByLabel("Keychain entry").selectOption("klaxon-fixture");
      await page.getByLabel("Allow Complete and Reopen this session").check();
      await page.getByRole("button", { name: "Connect for this session" }).click();
      await openNote("Today.md");
      await page.evaluate(async () => {
        const leaf = window.app.workspace.activeLeaf;
        const view = leaf.getViewState();
        await leaf.setViewState({ ...view, state: { ...view.state, mode: "preview" } });
      });
      const note = page.locator(".workspace-leaf.mod-active .markdown-reading-view");
      const row = note.getByRole("listitem").filter({ hasText: title });
      await row.getByRole("button", { name: "Complete", exact: true }).click();
      await row.getByRole("button", { name: "Reopen", exact: true }).waitFor();
      await observeOnAndroid();
      await note.getByRole("button", { name: "Refresh", exact: true }).click();
      const renamed = note.getByRole("listitem").filter({ hasText: editedTitle });
      await renamed.getByText(editedTitle, { exact: true }).waitFor();
      await renamed.getByRole("button", { name: "Reopen", exact: true }).waitFor();
      assert.equal(await row.count(), 0);
    }, pin);
  });
}

async function readOnAndroid(adb, publicId, editThroughMcp) {
  return withForegroundPlanner(adb, async page => {
    page.setDefaultTimeout(30_000);
    await page.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 60_000 });
    await page.getByRole("link", { name: "Tasks", exact: true }).click();
    await page.getByRole("group", { name: "Task status filter" }).getByRole("button", { name: "Done", exact: true }).click();
    const link = page.getByRole("list", { name: "Done tasks", exact: true }).getByRole("link", { name: title, exact: true });
    assert.equal(await link.getAttribute("data-task-link"), publicId);
    await link.click();
    await page.waitForURL("**/#/tasks/" + publicId);
    await page.getByRole("button", { name: "Reopen task", exact: true }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Status", exact: true }).inputValue(), "done");
    const field = page.getByRole("textbox", { name: "Title", exact: true });
    assert.equal(await field.inputValue(), title);
    const originalPage = await page.evaluate(() => performance.timeOrigin);
    const pid = adb("shell", "pidof", appId);
    await editThroughMcp();
    await page.waitForFunction(({ input, expected }) => input.isConnected && input.value === expected,
      { input: await field.elementHandle(), expected: editedTitle });
    assert.equal(new URL(page.url()).hash, "#/tasks/" + publicId);
    assert.equal(await page.evaluate(() => performance.timeOrigin), originalPage);
    assert.equal(adb("shell", "pidof", appId), pid);
    assert.equal(await page.getByRole("combobox", { name: "Status", exact: true }).inputValue(), "done");
  });
}

async function renameThroughMcp(siteUrl, bearer, workspacePublicId, task) {
  const editor = new Client({ name: "mobile-handoff-editor", version: "1.0.0" });
  try {
    await editor.connect(new StreamableHTTPClientTransport(new URL("/mcp", siteUrl), {
      authProvider: { token: async () => bearer },
    }));
    const result = await editor.callTool({ name: "update_task", arguments: { publicId: task.publicId,
      expectedRevision: task.revision, operationId: randomUUID(), patch: { title: editedTitle }, reason: editReason } });
    assert.ok(!result.isError, "MCP update_task succeeded");
    assert.equal(result.structuredContent.workspacePublicId, workspacePublicId);
    assert.equal(result.structuredContent.publicId, task.publicId);
    assert.equal(result.structuredContent.revision, task.revision + 1);
  } finally {
    await editor.close();
  }
}

async function withCredential(asOwner, workspaceId, label, scopes, action) {
  const bearer = "klx_" + randomBytes(32).toString("hex");
  const credential = await asOwner(client => client.mutation("agentCredentials:issue", { workspaceId, label, scopes,
    expiresAt: Date.now() + 3_600_000, tokenHash: createHash("sha256").update(bearer).digest("hex") }));
  try {
    return await action(bearer);
  } finally {
    const revoked = await asOwner(client => client.mutation("agentCredentials:revoke", { workspaceId, publicId: credential.publicId }));
    assert.ok(revoked.revokedAt);
  }
}

async function withOwner(url, account, owner, action) {
  const anonymous = new ConvexHttpClient(url, { logger: false });
  const client = new ConvexHttpClient(url, { logger: false });
  const login = await anonymous.mutation("auth:signInWithUsernamePassword", account);
  assert.ok(login.status === "complete" && login.tokens.userId === owner);
  let tokens = login.tokens;
  // APK packaging and cold boot outlast an access token. Keep one independent owner session.
  async function asOwner(check) {
    const renewed = await anonymous.mutation("auth:refreshSession", { refreshToken: tokens.refreshToken });
    assert.ok(renewed.kind === "rotated" && renewed.tokens.userId === owner);
    tokens = renewed.tokens;
    client.setAuth(tokens.accessToken);
    return check(client);
  }
  try {
    return await action(asOwner);
  } finally {
    client.clearAuth();
    await anonymous.mutation("auth:signOut", { refreshToken: tokens.refreshToken });
  }
}

test("the open Android planner and original Obsidian note observe an independent MCP edit to the completed task", { timeout: 900_000 }, async t => {
  const exe = process.env.KLAXON_TEST_OBSIDIAN_EXE;
  const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(exe && java, "Set KLAXON_TEST_OBSIDIAN_EXE and KLAXON_ANDROID_FIXTURE_JAVA");
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-p5-mobile-"));
  try {
    await withLocalProvider(async ({ url, siteUrl, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const account = { username: "handoff-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, account);
      const publicId = randomUUID();
      const apk = await packageAndroidDevelopment(root, owner, sdk, java);
      await withOwner(url, account, owner, async asOwner => {
        const { workspace, before } = await asOwner(async client => {
          const workspace = await client.mutation("workspaces:ensurePersonal", {});
          const workspaceId = workspace._id;
          await client.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
            command: { kind: "task.create", publicId, title, status: "ready", plannedDate: new Date().toLocaleDateString("sv-SE") } });
          const before = await client.query("tasks:get", { workspaceId, publicId });
          assert.ok(before.publicId === publicId && before.status === "ready" && before.revision === 1);
          return { workspace, before };
        });
        const workspaceId = workspace._id;
        async function observeHandoff(adb, pluginBearer, editorBearer) {
          await completeOnDesktop(exe, siteUrl, pluginBearer, workspace.publicId, () =>
            readOnAndroid(adb, publicId, async () => {
              const done = await asOwner(client => client.query("tasks:get", { workspaceId, publicId }));
              assert.equal(done._id, before._id);
              assert.equal(done.publicId, publicId);
              assert.equal(done.status, "done");
              assert.equal(done.revision, before.revision + 1);
              await renameThroughMcp(siteUrl, editorBearer, workspace.publicId, done);
            }));
        }
        const withWriters = adb =>
          withCredential(asOwner, workspaceId, "Disposable Obsidian", ["tasks:read", "tasks:write"], pluginBearer =>
            withCredential(asOwner, workspaceId, editorLabel, ["tasks:write"], editorBearer =>
              observeHandoff(adb, pluginBearer, editorBearer)));
        await withEmulator(root, sdk, (adb, bytes) => withPlannerRoute(adb, () =>
          withPlannerInstall(adb, bytes, apk, { ...account, owner }, () => withWriters(adb))));
        await asOwner(async client => {
          const after = await client.query("tasks:get", { workspaceId, publicId });
          assert.equal(after._id, before._id);
          assert.equal(after.publicId, publicId);
          assert.equal(after.title, editedTitle);
          assert.equal(after.status, "done");
          assert.equal(after.revision, before.revision + 2);
          const activity = await client.query("activity:list", { workspaceId, paginationOpts: { cursor: null, numItems: 50 } });
          assert.ok(activity.isDone);
          const edits = activity.page.filter(event => event.targetPublicId === publicId && event.action === "task.update");
          assert.deepEqual(edits.map(({ actor, reason, origin, revision }) => ({ actor, reason, origin, revision })),
            [{ actor: "Agent - " + editorLabel, reason: editReason, origin: "mcp", revision: after.revision }]);
          t.diagnostic(`Task ${publicId}: Obsidian completed ready r1 → done r2. Android saw Done and the original detail title. MCP renamed r2 → r3. The same foreground WebView displayed "${editedTitle}", and the original note showed it after Refresh. Owner Activity attributed r3 to "${editorLabel}" with reason "${editReason}".`);
        });
      });
    });
  } finally {
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^klaxon-p5-mobile-[a-z0-9]+$/i);
    await rm(path, { recursive: true, maxRetries: 12, retryDelay: 250 });
    await assert.rejects(access(path), { code: "ENOENT" });
  }
});
