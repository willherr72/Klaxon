import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { withWindowsHost } from "../../../spikes/p0/native/smoke.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const exe = resolve("apps/native/src-tauri/target/windows-development/cargo/debug/klaxon-v2-development.exe");

test("Windows Development signs in with entered credentials and resumes in a fresh process",
  { timeout: 240_000 }, async () => {
    await access(exe);
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-windows-interactive-sign-in-"));
    try {
      const runName = "klaxon-p0-session-" + randomBytes(3).toString("hex");
      const slotDir = join(root, runName);
      const slot = join(slotDir, "packaged.bin");
      const profile = join(root, "WebView2");
      await mkdir(slotDir);
      const capture = { runName, hosts: new Set(), browsers: new Set(), stdout: [], stderr: [] };
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = "windows-interactive-" + randomUUID();
        const password = randomBytes(24).toString("base64url");
        const incorrect = randomBytes(24).toString("base64url");
        const otherUsername = "windows-interactive-" + randomUUID();
        const otherPassword = randomBytes(24).toString("base64url");
        const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
          .catch(() => { throw new Error("Synthetic enrollment failed"); });
        const otherOwner = await admin.function("auth:enrollWithUsernamePassword", undefined,
          { username: otherUsername, password: otherPassword })
          .catch(() => { throw new Error("Second synthetic enrollment failed"); });
        const sessions = (userId = owner) => admin.function("public:listSessions", "auth", { userId });
        const env = {
          TEMP: root, TMP: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
          KLAXON_P0_LOCAL_OWNER_ID: owner,
          KLAXON_P0_LOCAL_USER: undefined,
          KLAXON_P0_LOCAL_PASSWORD: undefined,
        };

        await withWindowsHost(exe, profile, async page => {
          page.setDefaultTimeout(15_000);
          const signIn = page.getByRole("button", { name: "Sign in", exact: true });
          const user = page.getByLabel("Username", { exact: true });
          const secret = page.getByLabel("Password", { exact: true });
          const alert = page.getByRole("alert");
          const inbox = page.getByRole("link", { name: "Inbox", exact: true });
          await signIn.waitFor();
          await user.waitFor({ timeout: 3_000 });
          await secret.waitFor();
          assert.ok(await secret.getAttribute("type") === "password");
          await assert.rejects(access(slot), { code: "ENOENT" });
          async function submit(login, submittedPassword) {
            await user.fill(login).catch(() => { throw new Error("Could not enter the synthetic username"); });
            await secret.fill(submittedPassword)
              .catch(() => { throw new Error("Could not enter the synthetic password"); });
            await signIn.click();
          }
          async function denied(login, submittedPassword) {
            await submit(login, submittedPassword);
            await alert.waitFor();
            assert.ok((await alert.innerText()).match(/sign.in failed/i));
            assert.ok(await secret.inputValue() === "", "Expected the rejected password to clear");
            assert.equal(await inbox.count(), 0);
            assert.deepEqual(await sessions(), []);
            assert.deepEqual(await sessions(otherOwner), []);
            await assert.rejects(access(slot), { code: "ENOENT" });
          }
          await denied(username, incorrect);
          await denied(otherUsername, otherPassword);
          await submit(username, password);
          await inbox.waitFor();
          assert.equal((await sessions()).length, 1);
          assert.ok(await page.evaluate(async () =>
            Object.entries(localStorage).every(([key, value]) =>
              key === "klaxon.planner.theme" && ["system", "light", "dark"].includes(value))
            && sessionStorage.length === 0 && !document.cookie
            && (await indexedDB.databases()).length === 0 && (await caches.keys()).length === 0
          ), "Expected empty browser credential stores");
        }, capture, env);

        const sealed = await readFile(slot);
        for (const value of [owner, username, password, incorrect, otherUsername, otherPassword]) {
          assert.ok(!sealed.includes(Buffer.from(value)), "Expected a protected session record");
        }
        const [session] = await sessions();

        await withWindowsHost(exe, profile, async page => {
          page.setDefaultTimeout(15_000);
          await page.getByRole("link", { name: "Inbox", exact: true }).waitFor();
          const resumed = await sessions();
          assert.deepEqual(resumed.map(item => item.sessionId), [session.sessionId]);
          assert.ok(!(await readFile(slot)).equals(sealed), "Expected the protected record to rotate on resume");
          await page.getByRole("button", { name: "Sign out", exact: true }).click();
          await page.getByLabel("Password", { exact: true }).waitFor();
        }, capture, env);
        assert.deepEqual(await sessions(), []);
        await assert.rejects(access(slot), { code: "ENOENT" });

        await withWindowsHost(exe, profile, async page => {
          const secret = page.getByLabel("Password", { exact: true });
          await secret.waitFor({ timeout: 15_000 });
          assert.ok(await secret.inputValue() === "", "Expected an empty password after relaunch");
          assert.ok(await page.getByLabel("Username", { exact: true }).inputValue() === "",
            "Expected an empty username after relaunch");
          assert.equal(await page.getByRole("link", { name: "Inbox", exact: true }).count(), 0);
        }, capture, env);
        assert.deepEqual(await sessions(), []);
        await assert.rejects(access(slot), { code: "ENOENT" });
        assert.equal(capture.hosts.size, 3);
        assert.equal(capture.browsers.size, 3);
        const output = Buffer.concat([...capture.stdout, ...capture.stderr]);
        for (const value of [username, password, incorrect, otherUsername, otherPassword]) {
          assert.ok(!output.includes(Buffer.from(value)), "Fixture output contained a credential");
        }
      });
    } finally {
      const target = await realpath(root);
      assert.equal(target, root);
      assert.equal(dirname(target), temp);
      assert.match(basename(target), /^klaxon-windows-interactive-sign-in-[a-z0-9]+$/i);
      await rm(target, { recursive: true, maxRetries: 12, retryDelay: 250 });
      await assert.rejects(access(root), { code: "ENOENT" });
    }
  });
