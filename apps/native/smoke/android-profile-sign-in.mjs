import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withAndroidFixture } from "../../../spikes/p0/native/android-install.mjs";
import { withAndroidActivity } from "../../../spikes/p0/native/smoke.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { serial, withEmulator } from "./android-emulator.mjs";
import { withPlannerRoute } from "./android-planner-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true });
const field = (page, name) => page.getByLabel(name, { exact: true });

async function enroll(admin) {
  const username = "android-profile-" + randomUUID();
  const password = randomBytes(24).toString("base64url");
  const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password })
    .catch(() => { throw new Error("Synthetic enrollment failed"); });
  return { username, password, owner };
}

async function expectSignedOut(page) {
  await button(page, "Sign in").and(page.locator(":enabled")).waitFor();
  assert.ok(await field(page, "Username").inputValue() === "", "Expected an empty username");
  assert.ok(await field(page, "Password").inputValue() === "", "Expected an empty password");
  assert.equal(await field(page, "Password").getAttribute("type"), "password");
  assert.equal(await link(page, "Tasks").count(), 0);
}

async function submit(page, { username, password }) {
  // Fill failures can echo the field value in Playwright diagnostics.
  try {
    await field(page, "Username").fill(username);
    await field(page, "Password").fill(password);
  } catch {
    throw new Error("Could not enter the synthetic credentials");
  }
  await button(page, "Sign in").click();
}

async function checkTasks(url, { username, password, owner }, title, otherWorkspace) {
  const client = new ConvexHttpClient(url, { logger: false });
  const result = await client.mutation("auth:signInWithUsernamePassword", { username, password })
    .catch(() => { throw new Error("Control sign-in failed"); });
  assert.ok(result.status === "complete" && result.tokens.userId === owner, "Expected an independent owner session");
  client.setAuth(result.tokens.accessToken);
  const paginationOpts = { cursor: null, numItems: 10 };
  const inbox = workspaceId => client.query("tasks:list", { workspaceId, filter: { kind: "status", status: "inbox" }, paginationOpts });
  try {
    const workspaces = await client.query("workspaces:list", { paginationOpts });
    assert.equal(workspaces.page.length, 1);
    const workspace = workspaces.page[0]._id;
    const tasks = await inbox(workspace);
    assert.deepEqual(tasks.page.map(task => task.title), [title]);
    if (otherWorkspace) {
      assert.notEqual(workspace, otherWorkspace);
      await assert.rejects(inbox(otherWorkspace), error => error?.data === "WORKSPACE_UNAVAILABLE");
    }
    return workspace;
  } finally {
    await client.mutation("auth:signOut", { refreshToken: result.tokens.refreshToken })
      .catch(() => { throw new Error("Control sign-out failed"); });
  }
}

test("one Android Development APK signs in two accounts and resumes only a valid protected session",
  { timeout: 900_000 }, async () => {
    assert.ok(process.argv.length <= 4, "Supply a prebuilt Development APK followed by an optional --expect-abi flag");
    const abiFlag = process.argv[3];
    if (abiFlag !== undefined) assert.match(abiFlag, /^--expect-abi=(arm64-v8a|x86_64)$/);
    const expectedAbi = abiFlag?.slice("--expect-abi=".length);
    const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-android-profile-"));
    try {
      let apk = process.argv[2];
      if (!apk) {
        const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
        assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
        apk = await packageAndroidDevelopment(root, undefined, sdk, java);
      }
      await access(apk);
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const first = await enroll(admin);
        const second = await enroll(admin);
        assert.notEqual(first.owner, second.owner);
        const sessions = account => admin.function("public:listSessions", "auth", { userId: account.owner });
        const title = "First account task";
        const edited = title + " revised";
        const secondTitle = "Second account task";
        const slot = "no_backup/localprovider-standalone.bin";
        const pending = "no_backup/localprovider-standalone.signout";
        await withEmulator(root, sdk, async (adb, bytes) => {
          await withPlannerRoute(adb, route => withAndroidFixture(adb, apk, appId, async () => {
            if (expectedAbi) {
              const details = adb("shell", "dumpsys", "package", appId);
              const selectedAbi = /^\s*primaryCpuAbi=(\S+)/m.exec(details)?.[1];
              assert.equal(selectedAbi, expectedAbi, "Android PackageManager selected an unexpected package ABI");
            }
            // WebView click actionability depends on the guest continuing to render frames.
            adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
            adb("shell", "wm", "dismiss-keyguard");
            adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
            const missing = path => adb("shell", "run-as", appId, "test", "!", "-e", path);
            const sealed = () => bytes(["exec-out", "run-as", appId, "cat", slot]);
            const pids = new Set();
            const stop = () => {
              adb("shell", "am", "force-stop", appId);
              assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
            };
            const launch = action => withAndroidActivity(adb, serial, appId, async (page, pid) => {
              assert.ok(!pids.has(pid), "Expected a fresh app process");
              pids.add(pid);
              missing("cache/p0-local-input.json");
              page.setDefaultTimeout(20_000);
              try {
                await action(page);
              } catch (error) {
                const state = await page.evaluate(() => {
                  const target = [...document.querySelectorAll("button")].find(node => node.textContent.trim() === "Sign in");
                  const rect = target?.getBoundingClientRect();
                  return { signIn: Boolean(target), enabled: target ? !target.disabled : false,
                    bounds: rect && [rect.x, rect.y, rect.width, rect.height], height: window.visualViewport?.height,
                    focusedTag: document.activeElement?.tagName, visible: document.visibilityState,
                    retry: [...document.querySelectorAll("button")].some(node => node.textContent.trim() === "Retry saved session") };
                }).catch(() => ({ pageResponsive: false }));
                const focus = adb("shell", "dumpsys", "window").split(/\r?\n/).find(line => line.includes("mCurrentFocus="));
                const files = adb("shell", "run-as", appId, "ls", "-1", "no_backup").split(/\r?\n/);
                console.error("Android sign-in smoke state", { launch: pids.size, focus: focus?.trim(), ...state,
                  protectedSlot: files.includes(basename(slot)), pendingSignOut: files.includes(basename(pending)),
                  firstSessions: (await sessions(first)).length, secondSessions: (await sessions(second)).length });
                throw error;
              }
            }, { primaryUser: true, routedPlanner: true });
            let originalSession;
            await launch(async page => {
              await expectSignedOut(page);
              missing(slot);
              await submit(page, { username: first.username, password: randomBytes(24).toString("base64url") });
              await page.getByRole("alert").filter({ hasText: /sign-in failed/i }).waitFor();
              assert.ok(await field(page, "Password").inputValue() === "", "Expected rejected password to clear");
              assert.equal(await link(page, "Tasks").count(), 0);
              assert.equal((await sessions(first)).length, 0);
              assert.equal((await sessions(second)).length, 0);
              missing(slot);

              await submit(page, first);
              await link(page, "Tasks").click();
              await field(page, "New task title").fill(title);
              await button(page, "Add task").click();
              await button(page, "Edit " + title).click();
              await field(page, "Task title").fill(edited);
              await button(page, "Save").click();
              await link(page, edited).waitFor();
              const issued = await sessions(first);
              assert.equal(issued.length, 1);
              originalSession = issued[0].sessionId;
              assert.ok(originalSession);
            });
            stop();
            const initialRecord = sealed();
            assert.ok(initialRecord.length > 0);
            for (const value of [first.owner, first.username, first.password, originalSession]) {
              assert.ok(!initialRecord.includes(Buffer.from(value)), "A plaintext account value appeared in the protected slot");
            }
            async function expectResumed(page, previousRecord) {
              await link(page, "Tasks").click();
              await link(page, edited).waitFor();
              const resumed = await sessions(first);
              assert.ok(resumed.length === 1 && resumed[0].sessionId === originalSession, "Expected original server session");
              assert.ok(!sealed().equals(previousRecord), "Expected the protected grant to rotate on resume");
            }
            await launch(page => expectResumed(page, initialRecord));
            stop();
            const beforeOutage = sealed();
            route.remove();
            await launch(async page => {
              const retry = button(page, "Retry saved session");
              await retry.waitFor();
              assert.equal(await field(page, "Password").count(), 0);
              assert.equal(await link(page, "Tasks").count(), 0);
              assert.equal(await page.getByText(edited, { exact: true }).count(), 0);
              assert.ok(sealed().equals(beforeOutage), "Expected an unreachable issuer to leave the protected record intact");
              route.restore();
              await retry.click();
              await expectResumed(page, beforeOutage);
              if (!await button(page, "Sign out").isVisible()) await button(page, "More").click();
              await button(page, "Sign out").click();
              await expectSignedOut(page);
              assert.equal((await sessions(first)).length, 0);
              missing(slot);

              await submit(page, second);
              await link(page, "Tasks").click();
              await page.getByText("No inbox tasks.", { exact: true }).waitFor();
              assert.equal(await link(page, edited).count(), 0);
              await field(page, "New task title").fill(secondTitle);
              await button(page, "Add task").click();
              await link(page, secondTitle).waitFor();
            });
            stop();
            const issued = await sessions(second);
            assert.equal(issued.length, 1);
            const sessionIds = [issued[0].sessionId];
            const revoked = await admin.function("public:revokeSessions", "auth", { sessionIds });
            assert.ok(revoked.length === 1 && revoked[0] === sessionIds[0], "Expected the second session to be revoked");
            assert.equal((await sessions(second)).length, 0);
            assert.ok(sealed().length > 0, "Expected the device to discover revocation on restart");
            await launch(async page => {
              await expectSignedOut(page);
              missing(slot);
              await submit(page, first);
              await link(page, "Tasks").click();
              await link(page, edited).waitFor();
              assert.equal(await link(page, secondTitle).count(), 0);
              const latest = await sessions(first);
              assert.ok(latest.length === 1 && latest[0].sessionId !== originalSession, "Expected a new account session");
              route.remove();
              if (!await button(page, "Sign out").isVisible()) await button(page, "More").click();
              await button(page, "Sign out").click();
              const until = Date.now() + 20_000;
              while (!adb("shell", "run-as", appId, "ls", "-1", "no_backup").split(/\r?\n/).includes(basename(pending))) {
                assert.ok(Date.now() < until, "Expected a durable sign-out request");
                await delay(200);
              }
            });
            stop();
            assert.equal((await sessions(first)).length, 1);
            adb("shell", "run-as", appId, "test", "-f", pending);
            assert.ok(sealed().length > 0);
            route.restore();
            await launch(async page => {
              await expectSignedOut(page);
              missing(slot);
              missing(pending);
            });
            assert.equal((await sessions(first)).length, 0);
            assert.equal(pids.size, 5);
          }));
          assert.equal(adb("shell", "pm", "list", "packages", appId), "");
        });
        const firstWorkspace = await checkTasks(url, first, edited);
        await checkTasks(url, second, secondTitle, firstWorkspace);
        assert.equal((await sessions(first)).length, 0);
        assert.equal((await sessions(second)).length, 0);
      });
    } finally {
      assert.equal(await realpath(root), root);
      assert.equal(dirname(root), temp);
      assert.match(basename(root), /^klaxon-android-profile-[a-z0-9]+$/i);
      await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
      await assert.rejects(access(root), { code: "ENOENT" });
    }
  });
