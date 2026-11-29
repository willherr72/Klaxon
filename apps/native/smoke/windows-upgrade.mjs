import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const baselineCommit = "580aa2f390eca10f76e3c2040e9378423ca63c5b";
const binary = "klaxon-v2-development.exe";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function extractBaseline(root) {
  const source = join(root, "baseline");
  const archive = join(root, "baseline.tar");
  await mkdir(source);
  execFileSync("git", ["archive", "--output", archive, baselineCommit, "rust-toolchain.toml",
    "apps/native", "apps/web", "spikes/p0/native/src-tauri/src"], { cwd: repo, windowsHide: true });
  execFileSync("tar.exe", ["-xf", archive, "-C", source], { windowsHide: true });
  for (const app of ["apps/native", "apps/web"]) {
    const lock = async dir => (await readFile(join(dir, app, "package-lock.json"), "utf8")).replaceAll("\r\n", "\n");
    assert.ok(await lock(source) === await lock(repo), "Baseline requires matching local npm dependencies");
    await symlink(join(repo, app, "node_modules"), join(source, app, "node_modules"), "junction");
  }
  return source;
}

async function build(source) {
  const native = join(source, "apps/native");
  const output = join(native, "src-tauri/target/windows-development");
  const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  execFileSync(process.execPath, [npm, "run", "build:windows:development"], {
    cwd: native, windowsHide: true, stdio: "inherit",
    env: { ...process.env, CARGO_NET_OFFLINE: "true", npm_config_offline: "true", RUSTUP_AUTO_INSTALL: "0",
      KLAXON_NATIVE_FIXTURE_ORIGIN: "http://127.0.0.1:3230" },
  });
  const exe = join(output, "cargo/debug", binary);
  const bytes = await readFile(exe);
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(pe), 0x4550, "Expected a PE executable");
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, "Expected Windows x64");
  assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, "Expected PE32+");
  // IMAGE_DIRECTORY_ENTRY_SECURITY is the fifth PE32+ data directory.
  assert.equal(bytes.readBigUInt64LE(pe + 24 + 112 + 4 * 8), 0n, "Expected an unsigned fixture");
  const manifest = JSON.parse(await readFile(join(output, "asset-manifest.json"), "utf8"));
  const modules = manifest.files.filter(file => /^assets\/Development-[\w-]+\.js$/.test(file.path));
  assert.equal(modules.length, 1);
  return { exe, hash: sha256(bytes), planner: modules[0].path };
}

async function readTask(url, { username, password, owner }, publicId) {
  const control = new ConvexHttpClient(url, { logger: false });
  const login = await control.mutation("auth:signInWithUsernamePassword", { username, password });
  assert.ok(login.status === "complete" && login.tokens.userId === owner);
  control.setAuth(login.tokens.accessToken);
  try {
    const workspaces = await control.query("workspaces:list", { paginationOpts: { cursor: null, numItems: 2 } });
    assert.equal(workspaces.page.length, 1);
    const workspaceId = workspaces.page[0]._id;
    const row = await control.query("tasks:get", { workspaceId, publicId });
    assert.equal(row?.publicId, publicId);
    return { workspaceId, rowId: row._id, title: row.title, revision: row.revision };
  } finally {
    await control.mutation("auth:signOut", { refreshToken: login.tokens.refreshToken });
  }
}

async function checkLoadedPlanner(page, artifact) {
  const loaded = await page.evaluate(() => performance.getEntriesByType("resource").map(entry => entry.name));
  assert.ok(loaded.includes("http://tauri.localhost/" + artifact.planner), "Expected packaged planner " + artifact.planner);
}

test("Windows Development edits the original task after replacing the packaged executable", { timeout: 1_200_000 }, async t => {
  assert.equal(process.platform, "win32");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-win-upgrade-"));
  try {
    const before = await build(await extractBaseline(root));
    const after = await build(repo);
    assert.notEqual(before.planner, after.planner, "Expected different Development planner assets");
    assert.notEqual(before.hash, after.hash);
    t.diagnostic(baselineCommit + " EXE SHA-256 " + before.hash + " " + before.planner);
    t.diagnostic("Working tree EXE SHA-256 " + after.hash + " " + after.planner);

    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      const username = "win-upgrade-" + randomUUID();
      const password = randomBytes(24).toString("base64url");
      const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
      const sessions = () => admin.function("public:listSessions", "auth", { userId: owner });
      const account = { username, password, owner };
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      await mkdir(join(root, runName));
      const slot = join(root, runName, "packaged.bin");
      const capture = { runName, hosts: new Set(), browsers: new Set() };
      const profile = join(root, "WebView2");
      const exe = join(root, binary);
      const env = { TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
        KLAXON_P0_LOCAL_OWNER_ID: owner, KLAXON_P0_LOCAL_USER: undefined, KLAXON_P0_LOCAL_PASSWORD: undefined };
      const profileMarker = randomUUID();
      const title = "Synthetic Windows task before upgrade";
      const edited = "Synthetic Windows task after upgrade";
      await copyFile(before.exe, exe);
      assert.equal(sha256(await readFile(exe)), before.hash);
      const taskId = await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(20_000);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await checkLoadedPlanner(page, before);
        await page.getByLabel("New task title").fill(title);
        await page.getByRole("button", { name: "Add task", exact: true }).click();
        const id = await page.getByRole("link", { name: title, exact: true }).getAttribute("data-task-link");
        assert.match(id, /^[0-9a-f-]{36}$/);
        await page.evaluate(marker => localStorage.setItem("upgrade-test-marker", marker), profileMarker);
        return id;
      }, capture, { ...env, KLAXON_P0_LOCAL_USER: username, KLAXON_P0_LOCAL_PASSWORD: password });

      const original = await readTask(url, account, taskId);
      assert.equal(original.title, title);
      assert.equal(original.revision, 1);
      const initial = await sessions();
      assert.equal(initial.length, 1);
      const sealed = await readFile(slot);
      assert.ok(sealed.length > 0);
      // withWindowsHost has waited for both the native host and its profile-owned browser to exit.
      await copyFile(after.exe, exe);
      assert.equal(sha256(await readFile(exe)), after.hash);
      assert.ok((await readFile(slot)).equals(sealed));
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(20_000);
        await page.getByRole("link", { name: "Inbox", exact: true }).click();
        await checkLoadedPlanner(page, after);
        assert.equal(await page.evaluate(() => localStorage.getItem("upgrade-test-marker")), profileMarker);
        const link = page.getByRole("link", { name: title, exact: true });
        assert.equal(await link.getAttribute("data-task-link"), taskId);
        await link.click();
        const editor = page.getByRole("textbox", { name: "Title", exact: true });
        assert.equal(await editor.inputValue(), title);
        await editor.fill(edited);
        await page.getByRole("button", { name: "Save task", exact: true }).click();
        await page.getByRole("status").filter({ hasText: "Task saved." }).waitFor();
      }, capture, env);
      assert.equal(capture.hosts.size, 2);
      assert.equal(capture.browsers.size, 2);
      const resumed = await sessions();
      assert.equal(resumed.length, 1);
      assert.ok(initial[0].sessionId && resumed[0].sessionId === initial[0].sessionId);
      assert.ok(resumed[0].lastRefreshedAt > initial[0].lastRefreshedAt);
      const rotated = await readFile(slot);
      assert.ok(rotated.length > 0 && !rotated.equals(sealed));
      const updated = await readTask(url, account, taskId);
      assert.deepEqual(updated, { ...original, title: edited, revision: 2 });
      t.diagnostic("Task " + taskId + " row " + original.rowId + " revision 1 -> 2; same session refreshed");
    });
  } finally {
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^klaxon-win-upgrade-[a-z0-9]+$/i);
    await rm(path, { recursive: true, maxRetries: 12, retryDelay: 250 });
    await assert.rejects(access(path), { code: "ENOENT" });
  }
});
