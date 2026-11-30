import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const build = fileURLToPath(new URL("../src-tauri/target/windows-development/", import.meta.url));
const exe = join(build, "cargo/debug/klaxon-v2-development.exe");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const link = (scope, name) => scope.getByRole("link", { name, exact: true });

async function readDownload(directory, name) {
  const path = join(directory, name);
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      return await readFile(path);
    } catch (error) {
      if (error.code !== "ENOENT" || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}

async function signIn(page, credentials) {
  try {
    await page.getByLabel("Username", { exact: true }).fill(credentials.username);
    await page.getByLabel("Password", { exact: true }).fill(credentials.password);
  } catch {
    throw new Error("Could not enter synthetic fixture credentials");
  }
  await button(page, "Sign in").click();
}

test("Packaged Windows Settings saves both workspace files and opens the restored copy", { timeout: 300_000 }, async t => {
  const executable = await readFile(exe);
  const pe = executable.readUInt32LE(0x3c);
  assert.equal(executable.readUInt32LE(pe), 0x4550);
  assert.equal(executable.readUInt16LE(pe + 4), 0x8664);
  assert.equal(executable.readUInt16LE(pe + 24), 0x20b);
  assert.equal(executable.readBigUInt64LE(pe + 24 + 112 + 4 * 8), 0n, "Expected an unsigned Development fixture");
  const manifest = JSON.parse(await readFile(join(build, "asset-manifest.json"), "utf8"));
  const modules = manifest.files.filter(file => /^assets\/Development-[\w-]+\.js$/.test(file.path));
  assert.equal(modules.length, 1);
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-win-workspace-backup-"));
  try {
    const profile = join(root, "WebView2");
    const browserProfile = join(profile, "EBWebView", "Default");
    const downloads = join(root, "Downloads");
    const env = { TEMP: root, TMP: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming") };
    for (const key of Object.keys(process.env).filter(key => /^klaxon_p0_/i.test(key))) env[key] = undefined;
    for (const directory of [browserProfile, downloads, env.LOCALAPPDATA, env.APPDATA]) await mkdir(directory, { recursive: true });
    await writeFile(join(browserProfile, "Preferences"), JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true },
      savefile: { default_directory: downloads },
    }), { flag: "wx" });

    const capture = { hosts: new Set(), browsers: new Set() };
    await withLocalProvider(async ({ url, adminKey }) => {
      assert.equal(url, "http://127.0.0.1:3230");
      const credentials = { username: "windows-backup-" + randomUUID(), password: randomBytes(24).toString("base64url") };
      const admin = new ConvexHttpClient(url, { logger: false });
      admin.setAdminAuth(adminKey);
      await admin.function("auth:enrollWithUsernamePassword", undefined, credentials);
      const owner = new ConvexHttpClient(url, { logger: false });
      const auth = await owner.mutation("auth:signInWithUsernamePassword", credentials);
      assert.equal(auth.status, "complete");
      owner.setAuth(auth.tokens.accessToken);
      const source = await owner.mutation("workspaces:ensurePersonal", {});
      const publicId = randomUUID();
      const title = "Révision du site 🧭";
      const description = "現場".repeat(16_384);
      await owner.mutation("tasks:apply", { workspaceId: source._id, operationId: randomUUID(),
        command: { kind: "task.create", publicId, title, description, status: "inbox" } });
      const exportArchive = async workspaceId => (await owner.query("backups:exportWorkspace", { workspaceId })).archive;
      const workspaces = async () => (await owner.query("workspaces:list", { paginationOpts: { numItems: 5, cursor: null } })).page;
      const expected = await exportArchive(source._id);
      await withWindowsHost(exe, profile, async page => {
        page.setDefaultTimeout(20_000);
        const cdp = await page.context().browser().newBrowserCDPSession();
        try {
          // Route Chromium downloads to this run's private directory before initiating either export.
          await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
          await page.waitForFunction(path => performance.getEntriesByName(location.origin + "/" + path).length > 0, modules[0].path);
          const renderer = await page.context().newCDPSession(page);
          try {
            await renderer.send("Page.enable");
            const { frameTree } = await renderer.send("Page.getFrameTree");
            const asset = await renderer.send("Page.getResourceContent", { frameId: frameTree.frame.id,
              url: new URL(modules[0].path, page.url()).href });
            assert.equal(sha256(Buffer.from(asset.content, asset.base64Encoded ? "base64" : "utf8")), modules[0].sha256);
          } finally {
            await renderer.detach();
          }
          await signIn(page, credentials);
          await page.getByRole("heading", { name: "Today", exact: true }).waitFor();
          if (!await link(page, "Settings").isVisible()) await page.getByRole("button", { name: "More", exact: true }).click();
          await link(page, "Settings").click();
          const section = page.getByRole("region", { name: "Workspace backup" });
          await button(section, "Export workspace").click();
          await section.getByText("Download requested.", { exact: true }).waitFor();
          await section.getByText("Download details", { exact: true }).click();
          const requestedAt = await section.locator("time").getAttribute("datetime");
          assert.equal(new Date(requestedAt).toISOString(), requestedAt);
          const filename = "klaxon-workspace-" + requestedAt.replaceAll(":", "-") + ".json";
          await section.getByText(filename, { exact: true }).waitFor();
          const bytes = await readDownload(downloads, filename);
          assert.ok(bytes.equals(Buffer.from(expected, "utf8")), "Saved archive must match the independent owner export");
          const digest = sha256(bytes);
          await section.getByText(digest, { exact: true }).waitFor();
          await button(section, "Save download details").click();
          const detailsName = filename.replace(/\.json$/, ".details.json");
          const details = JSON.parse(await readDownload(downloads, detailsName));
          assert.deepEqual(details, { format: "klaxon-workspace-download", version: 1, workspacePublicId: source.publicId,
            filename, requestedAt, sha256: digest });
          assert.deepEqual((await readdir(downloads)).sort(), [detailsName, filename].sort());

          // Select the actual downloaded path without opening the current Windows user's shell picker.
          const file = section.getByLabel("Workspace backup file");
          await file.setInputFiles(join(downloads, filename));
          await button(section, "Cancel restore").click();
          assert.deepEqual((await workspaces()).map(row => row.publicId), [source.publicId]);
          await file.setInputFiles(join(downloads, filename));
          await button(section, "Restore as new workspace").click();
          const open = link(section, "Open restored workspace");
          await open.waitFor();
          const copies = (await workspaces()).filter(row => row._id !== source._id);
          assert.equal(copies.length, 1);
          const [copy] = copies;
          assert.notEqual(copy.publicId, source.publicId);
          assert.equal(new URL(await open.getAttribute("href"), page.url()).searchParams.get("workspace"), copy.publicId);
          for (const workspace of [source, copy]) assert.ok(await exportArchive(workspace._id) === expected);
          await open.click();
          const task = link(page, title);
          await task.waitFor();
          assert.equal(new URL(page.url()).searchParams.get("workspace"), copy.publicId);
          assert.equal(await task.getAttribute("data-task-link"), publicId);
          await task.click();
          const notes = page.getByRole("textbox", { name: "Description / notes", exact: true });
          assert.ok(await notes.inputValue() === description, "Task Detail must retain the entire Unicode description");
          t.diagnostic("Saved and restored " + bytes.length + " archive bytes, SHA-256 " + digest +
            ", into a distinct workspace. Verified Task Detail with " + Buffer.byteLength(description) + " bytes of Unicode notes.");
        } finally {
          await cdp.detach();
        }
      }, capture, env);
      await owner.mutation("auth:signOut", { refreshToken: auth.tokens.refreshToken });
      assert.equal(capture.hosts.size, 1);
      assert.equal(capture.browsers.size, 1);
      t.diagnostic("Unsigned Windows executable SHA-256 " + sha256(executable) + ", packaged module " + modules[0].path);
    });
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-win-workspace-backup-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
    await assert.rejects(access(root), { code: "ENOENT" });
  }
});
