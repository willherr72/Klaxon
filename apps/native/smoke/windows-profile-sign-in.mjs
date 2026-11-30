import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = fileURLToPath(new URL("../src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe", import.meta.url));
const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true });
const missing = path => assert.rejects(access(path), { code: "ENOENT" });

async function enroll(admin) {
  const username = "windows-profile-" + randomUUID();
  const password = randomBytes(24).toString("base64url");
  const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
    .catch(() => { throw new Error("Synthetic enrollment failed"); });
  return { username, password, owner };
}

async function expectSignedOut(page) {
  await button(page, "Sign in").waitFor();
  for (const label of ["Username", "Password"]) {
    const field = page.getByLabel(label, { exact: true });
    await field.waitFor();
    assert.ok(await field.inputValue() === "", "Signed-out form must start empty");
  }
  assert.equal(await link(page, "Tasks").count(), 0);
}

async function signIn(page, { username, password }) {
  // Playwright's fill diagnostics may include the value it tried to enter.
  try {
    await page.getByLabel("Username", { exact: true }).fill(username);
    await page.getByLabel("Password", { exact: true }).fill(password);
  } catch {
    throw new Error("Could not enter the synthetic credentials");
  }
  await button(page, "Sign in").click();
  await link(page, "Tasks").click();
}

test("Windows Development uses the current profile for sign-in, resume and account switching",
  { timeout: 300_000 }, async () => {
    await access(exe);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-windows-profile-"));
    async function verifyRoot() {
      assert.equal(await realpath(root), root);
      assert.equal(dirname(root), temp);
      assert.match(basename(root), /^klaxon-windows-profile-[a-z0-9]+$/i);
    }
    try {
      await verifyRoot();
      const profile = join(root, "WebView2");
      const env = { TEMP: root, TMP: root, LOCALAPPDATA: join(root, "Local"), APPDATA: join(root, "Roaming") };
      for (const dir of [env.LOCALAPPDATA, env.APPDATA, profile]) {
        await mkdir(dir);
        assert.equal(await realpath(dir), dir);
        assert.equal(dirname(dir), root);
      }
      // withWindowsHost inherits process.env. Node omits undefined values when spawning.
      for (const key of Object.keys(process.env).filter(key => /^klaxon_p0_/i.test(key))) env[key] = undefined;
      const host = { hosts: new Set(), browsers: new Set(), stdout: [], stderr: [] };
      const launch = (action, { args = [], ...options } = {}) => {
        const inherited = { ...process.env, ...env };
        assert.ok(Object.keys(inherited).every(key => !/^klaxon_p0_/i.test(key) || inherited[key] === undefined));
        assert.ok(!host.runName);
        return withWindowsHost(exe, profile, async page => {
          page.setDefaultTimeout(20_000);
          await action(page);
        }, host, env, args, options);
      };
      const appDir = join(env.LOCALAPPDATA, "dev.klaxon.v2.development");
      const slot = join(appDir, "session.bin");
      await missing(appDir);
      const pending = join(appDir, "session.signout-pending");
      await withLocalProvider(async ({ url, adminKey, stop, start }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const first = await enroll(admin);
        const second = await enroll(admin);
        const sessions = account => admin.function("public:listSessions", "auth", { userId: account.owner });
        const title = "Synthetic Windows task " + randomUUID();
        const draft = "Device-only Windows capture " + randomUUID();
        const captureField = page => page.getByRole("textbox", { name: "Capture text", exact: true });
        let taskId, taskUri, sessionId;
        await withLoopbackRelay(3230, relay => launch(async page => {
          await expectSignedOut(page);
          await missing(slot);
          assert.equal((await sessions(first)).length, 0);
          await signIn(page, first);
          const issued = await sessions(first);
          assert.equal(issued.length, 1);
          sessionId = issued[0].sessionId;
          assert.ok(sessionId);
          await page.getByLabel("New task title").fill(title);
          await button(page, "Add task").click();
          const task = link(page, title);
          taskId = await task.getAttribute("data-task-link");
          assert.ok(taskId);
          await task.click();
          await page.getByText("Windows task link", { exact: true }).click();
          taskUri = await page.getByRole("textbox", { name: "Windows task link", exact: true }).inputValue();
          assert.match(taskUri, /^klaxon-dev:\/\/task\/[a-f0-9-]+\/[a-f0-9-]+$/);
          assert.equal(taskUri.split("/").at(-1), taskId);
          await button(page, "Close task").click();
          await link(page, "Capture").click();
          await captureField(page).and(page.locator(":enabled:not([readonly])")).waitFor();
          relay.disconnect();
          await button(page, "Save on this device").waitFor();
          await captureField(page).fill(draft);
          await button(page, "Save on this device").click();
          await page.getByText(draft, { exact: true }).waitFor();
        }, { plannerRelayPort: relay.port }));
        const sealed = await readFile(slot);
        assert.ok(sealed.length > 0);
        for (const value of [first.owner, first.username, first.password, sessionId]) {
          for (const encoding of ["utf8", "utf16le"]) {
            assert.ok(!sealed.includes(Buffer.from(value, encoding)), "Profile session record must be protected");
          }
        }

        await stop();
        await launch(async page => {
          const retry = button(page, "Retry saved session");
          await retry.waitFor();
          assert.equal(await page.getByLabel("Password", { exact: true }).count(), 0);
          assert.equal(await link(page, title).count(), 0);
          await start();
          await retry.click();
          const editor = page.getByRole("textbox", { name: "Title", exact: true });
          await editor.waitFor();
          assert.equal(await editor.inputValue(), title);
          await button(page, "Close task").click();
          await link(page, "Tasks").click();
          assert.equal(await link(page, title).getAttribute("data-task-link"), taskId);
          await page.getByText(draft, { exact: true }).waitFor();
          const resumed = await sessions(first);
          assert.ok(resumed.length === 1 && resumed[0].sessionId === sessionId, "Expected the original server session");
          assert.ok(!(await readFile(slot)).equals(sealed), "Expected the protected refresh record to rotate");
          await button(page, "Sign out").click();
          await expectSignedOut(page);
          assert.equal((await sessions(first)).length, 0);
          await missing(slot);

          await signIn(page, second);
          await page.getByText("No inbox tasks.", { exact: true }).waitFor();
          assert.equal((await sessions(second)).length, 1);
          assert.equal(await link(page, title).count(), 0);
          await link(page, "Capture").click();
          await captureField(page).and(page.locator(":enabled:not([readonly])")).waitFor();
          assert.ok(await captureField(page).inputValue() === "");
          assert.equal(await page.getByText(draft, { exact: true }).count(), 0);
          assert.equal(await button(page, "Sync pending capture").count(), 0);
          await stop();
          await button(page, "Sign out").click();
          // Keep the backend stopped until the signed-in process has exited.
          // The marker means the native provider persisted the owner's request.
          for (let attempt = 0; attempt < 150 && !existsSync(pending); attempt++) {
            await delay(100);
          }
          await access(pending);
        }, { args: [taskUri] });
        await start();
        assert.equal((await sessions(second)).length, 1);
        await access(pending);
        await launch(expectSignedOut);
        assert.equal((await sessions(second)).length, 0);
        await missing(slot);
        await missing(pending);
        assert.equal(host.hosts.size, 3);
        assert.equal(host.browsers.size, 3);
        const output = Buffer.concat([...host.stdout, ...host.stderr]);
        for (const account of [first, second]) {
          for (const value of [account.username, account.password]) {
            assert.ok(!output.includes(Buffer.from(value)), "Host diagnostics contained a credential");
          }
        }
      }, 3230, { restartable: true });
    } finally {
      await verifyRoot();
      await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
      await missing(root);
    }
  });
