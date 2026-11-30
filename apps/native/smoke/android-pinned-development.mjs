import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { withAndroidFixture } from "../../../spikes/p0/native/android-install.mjs";
import { withAttachedPlanner } from "./android-planner-fixture.mjs";
import { hostedProviderConnections } from "../../../spikes/p0/build-policy.mjs";
import { dismissFirstBootDialog, focus, withEmulator } from "./android-emulator.mjs";

const origin = "https://offline-proof-v2.convex.cloud";
const appId = "dev.klaxon.v2.androiddevelopment.doffline_proof_v2";
const activity = "dev.klaxon.v2.androiddevelopment.MainActivity";
const apk = fileURLToPath(new URL("../src-tauri/target/android-development-pinned/doffline-proof-v2/klaxon-v2-development-aarch64-debug.apk", import.meta.url));

async function requirePlannerFocus(adb) {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const window = focus(adb);
    if (window.endsWith(" " + appId + "/" + activity + "}")) return;
    assert.ok(Date.now() < deadline, "Expected Android input focus on the pinned planner. " + window);
    dismissFirstBootDialog(adb, window);
    await delay(350);
  }
}

async function checkForegroundPlanner(adb, check, t) {
  adb("shell", "am", "start", "-W", "--user", "0", "-n", appId + "/" + activity);
  await requirePlannerFocus(adb);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stable = await withAttachedPlanner(adb, appId, async (page, stillAttached) => {
      try {
        await check(page);
      } catch (error) {
        if (!await stillAttached()) return false;
        t.diagnostic(focus(adb));
        t.diagnostic(JSON.stringify(await page.evaluate(() => ({
          online: navigator.onLine, visibility: document.visibilityState, pageAgeMs: Math.round(performance.now()),
          buttons: [...document.querySelectorAll("button")].map(node => node.textContent),
          pendingCallbacks: window.__TAURI_INTERNALS__?.callbacks?.size,
        })).catch(() => ({ pageResponsive: false }))));
        throw error;
      }
      await requirePlannerFocus(adb);
      return stillAttached();
    });
    if (stable) return;
    // Only these synthetic, signed-out checks may be repeated after the Activity replaces its WebView.
    t.diagnostic("The Activity replaced its WebView. Rechecking the attached planner.");
  }
  assert.fail("Android repeatedly replaced the planner WebView during the pinned smoke");
}

async function requireOfflineSignIn(page) {
  await page.getByText("Offline. Reconnect to sign in.", { exact: true }).waitFor();
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  await signIn.waitFor({ timeout: 15_000 });
  assert.ok(await signIn.isDisabled());
}

test("arm64 Android planner keeps its compiled HTTPS origin and shows offline sign-in", { timeout: 600_000 }, async t => {
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-android-pinned-"));
  try {
    await withEmulator(root, sdk, adb => withAndroidFixture(adb, apk, appId, async () => {
      assert.match(adb("shell", "dumpsys", "package", appId), /\bprimaryCpuAbi=arm64-v8a\b/);
      adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
      adb("shell", "wm", "dismiss-keyguard");
      adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
      await checkForegroundPlanner(adb, async page => {
        await requireOfflineSignIn(page);
        const actual = await page.evaluate(async () => {
          const settings = window.__KLAXON_NATIVE_DEVELOPMENT__;
          const invoke = (command, args) => Promise.race([
            window.__TAURI_INTERNALS__.invoke(command, args),
            new Promise((_, reject) => setTimeout(() => reject(new Error(command + " did not reply")), 15_000)),
          ]);
          return {
            online: navigator.onLine,
            origin: settings.origin, platform: settings.platform, loopback: settings.androidLoopback,
            interactive: settings.interactiveSignIn,
            changed: Reflect.set(settings, "origin", "http://127.0.0.1:3230"),
            native: await invoke("android_provider_preflight"),
            session: await invoke("local_resume"),
            reminders: await invoke("android_reminder_session", { action: "inspect" })
              .then(() => "available", error => String(error)),
          };
        });
        assert.deepEqual(actual, { online: false, origin, platform: "android", loopback: false,
          interactive: true, changed: false, native: "planner-development", session: "signed-out", reminders: "unavailable" });
        const response = await page.reload();
        const csp = (await response.headerValue("content-security-policy"))
          ?? await page.locator('meta[http-equiv="Content-Security-Policy" i]').getAttribute("content");
        assert.ok(csp.split(";").map(value => value.trim()).includes("connect-src " + hostedProviderConnections(origin)), csp);
        await requireOfflineSignIn(page);
      }, t);
      const coldPid = adb("shell", "pidof", appId);
      adb("shell", "am", "force-stop", appId);
      await checkForegroundPlanner(adb, async page => {
        // A reload can arrive before the new process has finished checking its saved session.
        await page.reload();
        await requireOfflineSignIn(page);
      }, t);
      assert.notEqual(adb("shell", "pidof", appId), coldPid);
    }));
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-android-pinned-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
  }
});
