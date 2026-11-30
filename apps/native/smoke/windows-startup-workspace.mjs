import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const build = fileURLToPath(new URL("../src-tauri/target/windows-development/", import.meta.url));
const exe = join(build, "cargo/debug/klaxon-v2-development.exe");
const link = (page, name) => page.getByRole("link", { name, exact: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });

async function createTask(control, workspaceId, title) {
  const publicId = randomUUID();
  await control.mutation("tasks:apply", { workspaceId, operationId: randomUUID(),
    command: { kind: "task.create", publicId, title, status: "inbox" } });
  return { publicId, title };
}

async function showTask(page, expected, excluded) {
  await link(page, "Tasks").click();
  const task = link(page, expected.title);
  await task.waitFor();
  assert.equal(await task.getAttribute("data-task-link"), expected.publicId);
  assert.equal(await link(page, excluded.title).count(), 0);
}

async function openSettings(page) {
  if (!await link(page, "Settings").isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
  await link(page, "Settings").click();
}

test("Windows Development resumes its saved startup workspace and can return to Personal", { timeout: 300_000 }, async t => {
  await access(exe);
  const manifest = JSON.parse(await readFile(join(build, "asset-manifest.json"), "utf8"));
  const plannerModules = manifest.files.filter(file => /^assets\/Development-[\w-]+\.js$/.test(file.path));
  assert.equal(plannerModules.length, 1);
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-win-startup-"));
  try {
    const profile = join(root, "WebView2");
    const env = { TEMP: root, TMP: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming") };
    for (const key of Object.keys(process.env).filter(key => /^klaxon_p0_/i.test(key))) env[key] = undefined;
    for (const path of [profile, env.LOCALAPPDATA, env.APPDATA]) await mkdir(path);
    const capture = { hosts: new Set(), browsers: new Set() };
    const launch = action => withWindowsHost(exe, profile, async page => {
      page.setDefaultTimeout(20_000);
      await page.waitForFunction(path => performance.getEntriesByName("http://tauri.localhost/" + path).length > 0,
        plannerModules[0].path);
      await action(page);
    }, capture, env);
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const credentials = { username: "windows-startup-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const control = new ConvexHttpClient(url, { logger: false });
      const login = await control.mutation("auth:signInWithUsernamePassword", credentials);
      assert.ok(login.status === "complete" && login.tokens.userId === owner);
      control.setAuth(login.tokens.accessToken);
      const personal = await control.mutation("workspaces:ensurePersonal", {});
      const { archive } = await control.query("backups:exportWorkspace", { workspaceId: personal._id });
      const copy = await control.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
      const original = await createTask(control, personal._id, "Personal startup task");
      const restored = await createTask(control, copy.workspaceId, "Restored startup task");
      await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
      const sessions = () => admin.function("public:listSessions", "auth", { userId: owner });
      assert.equal((await sessions()).length, 0);
      await launch(async page => {
        try {
          await page.getByLabel("Username", { exact: true }).fill(credentials.username);
          await page.getByLabel("Password", { exact: true }).fill(credentials.password);
        } catch {
          throw new Error("Could not enter the synthetic credentials");
        }
        await button(page, "Sign in").click();
        await showTask(page, original, restored);
        await openSettings(page);
        await button(page, "Browse workspaces").click();
        await page.getByRole("link", { name: new RegExp(copy.workspacePublicId) }).click();
        await showTask(page, restored, original);
        await openSettings(page);
        await button(page, "Manage startup workspace").click();
        await button(page, "Use this workspace at startup").click();
        await page.getByText("This workspace opens at startup.", { exact: true }).waitFor();
      });
      const before = await sessions();
      assert.equal(before.length, 1);
      await access(join(env.LOCALAPPDATA, "dev.klaxon.v2.development/session.bin"));
      await launch(async page => {
        await page.getByText("Workspace ID " + copy.workspacePublicId, { exact: true }).waitFor();
        assert.equal(new URL(page.url()).searchParams.get("workspace"), copy.workspacePublicId);
        await showTask(page, restored, original);
        await link(page, "Return to personal workspace").click();
        await showTask(page, original, restored);
        assert.equal(new URL(page.url()).searchParams.get("personal"), "1");
      });
      const after = await sessions();
      assert.equal(after.length, 1);
      assert.equal(after[0].sessionId, before[0].sessionId);
      assert.equal(capture.hosts.size, 2);
      assert.equal(capture.browsers.size, 2);
      t.diagnostic("Verified two native processes, two WebView2 processes and one resumed account session. Packaged module " + plannerModules[0].path);
    });
  } finally {
    assert.equal(dirname(await realpath(root)), temp);
    assert.match(basename(root), /^klaxon-win-startup-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
    await assert.rejects(access(root), { code: "ENOENT" });
  }
});
