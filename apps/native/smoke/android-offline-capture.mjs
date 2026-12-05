import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withLoopbackRelay } from "../../../spikes/p0/native/local-provider/relay.mjs";
import { readFixtureFile } from "../../../spikes/p0/native/packaged-session/adb-file.mjs";
import { withLocalProvider } from "../../backend/test/provider.local.mjs";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { dismissFirstBootDialog, focus, withEmulator } from "./android-emulator.mjs";
import { withForegroundPlanner, withPlannerInstall, withPlannerRoute } from "./android-planner-fixture.mjs";
import { assertCommitted, savedRows, withholdCaptureAck } from "./offline-capture-fixture.mjs";

const { ConvexHttpClient } = createRequire(new URL("../../web/package.json", import.meta.url))("convex/browser");
const body = "Android 現場記録\n" + "界".repeat(32_755); // 32,768 UTF-16 code units after editing the share.
const recordFile = "no_backup/planner-pending-capture-v1.bin";
const empty = { captures: [], creates: [] };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const field = page => page.getByRole("textbox", { name: "New thought", exact: true });
const pending = page => page.getByText("Pending thought on this device.", { exact: true });
const upgrade = process.argv.includes("--upgrade");

async function capturePackages(root, owner, sdk, java) {
  if (!upgrade) return { baseline: await packageAndroidDevelopment(root, owner, sdk, java) };
  const androidHome = join(root, "signing");
  await mkdir(androidHome);
  const key = ["-keystore", join(androidHome, "debug.keystore"), "-alias", "androiddebugkey", "-storepass", "android"];
  execFileSync(join(java, "bin/keytool.exe"), ["-genkeypair", ...key, "-keypass", "android", "-keyalg", "RSA",
    "-validity", "30", "-dname", "CN=Klaxon disposable capture upgrade"], { windowsHide: true, stdio: "pipe" });
  const baseline = await packageAndroidDevelopment(join(root, "before"), owner, sdk, java, { androidHome, versionCode: 6101 });
  const replacement = await packageAndroidDevelopment(join(root, "after"), owner, sdk, java, { androidHome, versionCode: 6102 });
  const certificate = execFileSync(join(java, "bin/keytool.exe"), ["-exportcert", ...key], { windowsHide: true });
  const signer = createHash("sha256").update(certificate).digest("hex");
  for (const apk of [baseline, replacement]) {
    const verified = execFileSync(join(java, "bin/java.exe"), ["-jar", join(sdk, "build-tools/36.0.0/lib/apksigner.jar"),
      "verify", "--print-certs", apk], { windowsHide: true, encoding: "utf8" });
    assert.deepEqual([...verified.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\w+)\s*$/gm)].map(match => match[1]), [signer]);
  }
  return { baseline, replacement };
}

function installedUid(adb, expectedCode) {
  const info = adb("shell", "pm", "list", "packages", "--user", "0", "--show-versioncode", "-U", appId);
  assert.ok(info.startsWith("package:" + appId + " "));
  assert.equal(Number(/\bversionCode:(\d+)\b/.exec(info)?.[1]), expectedCode);
  const uid = /\buid:(\d+)\b/.exec(info)?.[1];
  assert.ok(uid);
  return uid;
}

function invoke(page, command, args) {
  return page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
}
const read = (page, scope) => invoke(page, "android_pending_capture_read", { scope });

async function checkHidden(page) {
  assert.equal(await pending(page).count(), 0);
  assert.equal(await button(page, "Sync pending thought").count(), 0);
  assert.ok(!(await page.locator("body").innerText()).includes(body));
}

async function queueOffline(page, scope, witness, route, relay, adb) {
  try {
    await button(page, "Sign in").click({ timeout: 60_000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      ready: document.readyState, route: location.hash, title: document.title,
      headings: [...document.querySelectorAll("h1, h2")].map(item => item.textContent),
      buttons: [...document.querySelectorAll("button")].slice(0, 5).map(item => item.textContent),
      hidden: document.hidden, focused: document.hasFocus(), online: navigator.onLine,
      signInDisabled: document.querySelector("button.primary")?.disabled,
      androidLoopback: window.__KLAXON_NATIVE_DEVELOPMENT__?.androidLoopback === true,
      native: Boolean(window.__KLAXON_NATIVE_DEVELOPMENT__), bridge: Boolean(window.__TAURI_INTERNALS__),
    }));
    throw new Error("Android sign-in did not become available " + JSON.stringify({ ...state, window: focus(adb) }), { cause: error });
  }
  await page.getByRole("link", { name: "Thoughts", exact: true }).click();
  await field(page).and(page.locator(":enabled:not([readonly])")).waitFor();
  await button(page, "Save thought").waitFor();
  route.remove();
  relay.disconnect();
  assert.ok(relay.evidence().connectionsCut > 0);
  const save = button(page, "Save on this device");
  await save.waitFor();
  await field(page).fill("Synthetic discarded Android capture");
  await save.click();
  await pending(page).waitFor();
  await button(page, "Discard pending thought").click();
  await button(page, "Confirm discard").click();
  await page.getByText("Pending thought discarded.", { exact: true }).waitFor();
  assert.equal(await read(page, scope), null);
  assert.deepEqual(await savedRows(await witness(), scope.workspaceId), empty);

  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await page.waitForURL("**/#/inbox");
  const sharedText = "Synthetic-offline-share-before-edit";
  // Deliver an ordinary package-targeted Android share while the planner has no backend route.
  adb("shell", "am", "start", "-W", "--user", "0", "-a", "android.intent.action.SEND", "-t", "text/plain",
    "--es", "android.intent.extra.TEXT", sharedText, "-p", appId);
  await page.waitForURL("**/#/thoughts");
  await page.waitForFunction(expected => document.querySelector("textarea[data-quick-capture]")?.value === expected,
    sharedText);
  await field(page).and(page.locator(":enabled:not([readonly])")).waitFor();
  assert.equal(await read(page, scope), null);
  assert.deepEqual(await savedRows(await witness(), scope.workspaceId), empty);
  await field(page).fill(body);
  await save.click();
  await pending(page).waitFor();
  assert.ok(await button(page, "Sync pending thought").isDisabled());
  const record = await read(page, scope);
  assert.equal(record.body, body);
  assert.match(record.publicId, /^[a-f0-9-]{36}$/);
  assert.match(record.operationId, /^[a-f0-9-]{36}$/);
  assert.notEqual(record.publicId, record.operationId);
  await assert.rejects(invoke(page, "plugin:local-provider-fixture|pendingCapture", {
    action: "read", scope: JSON.stringify(scope),
  }));
  await assert.rejects(invoke(page, "android_pending_capture_save", {
    scope, entry: { operationId: randomUUID(), publicId: randomUUID(), body: "Synthetic second capture" },
  }));
  for (const different of [{ ...scope, userId: "another-owner" }, { ...scope, workspacePublicId: randomUUID() },
    { ...scope, workspaceId: "another-workspace" }]) {
    assert.equal(await read(page, different), null);
    await invoke(page, "android_pending_capture_clear", { scope: different, operationId: record.operationId });
  }
  await invoke(page, "android_pending_capture_clear", { scope, operationId: randomUUID() });
  assert.deepEqual(await read(page, scope), record);
  assert.deepEqual(await savedRows(await witness(), scope.workspaceId), empty);
  return record;
}

async function exercise(adb, bytes, route, relay, scope, other, witness, replacement, t) {
  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "wm", "dismiss-keyguard");
  adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
  const launch = action => withForegroundPlanner(adb, async page => {
    const deadline = Date.now() + 60_000;
    let window = focus(adb);
    while (!window.includes(appId + "/") && Date.now() < deadline) {
      dismissFirstBootDialog(adb, window);
      await delay(400);
      window = focus(adb);
    }
    assert.ok(window.includes(appId + "/"), "Expected foreground planner, found " + window);
    page.setDefaultTimeout(30_000);
    return action(page);
  });
  const sealedRecord = () => readFixtureFile(bytes, appId, recordFile);
  function stop() {
    adb("shell", "am", "force-stop", appId);
    assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
    adb("shell", "run-as", appId, "test", "!", "-e", "cache/p0-local-input.json");
  }

  const record = await launch(page => queueOffline(page, scope, witness, route, relay, adb));
  stop();
  const sealed = sealedRecord();
  assert.ok(sealed.length > 0);
  for (const value of [...body.split("\n"), record.operationId, record.publicId, ...Object.values(scope)]) {
    for (const encoding of ["utf8", "utf16le"]) assert.ok(!sealed.includes(Buffer.from(value, encoding)));
  }
  if (replacement) {
    const uid = installedUid(adb, 6101);
    assert.match(adb("install", "-r", replacement), /(?:^|\n)Success$/);
    assert.equal(installedUid(adb, 6102), uid);
    assert.deepEqual(sealedRecord(), sealed);
    t.diagnostic("Offline Android upgrade 6101 -> 6102 retained UID " + uid + " and the sealed capture file.");
  }
  await launch(async page => {
    await page.getByText("Could not open the native session. Check the connection to the local Klaxon server and try again.", { exact: true }).waitFor();
    await checkHidden(page);
    await assert.rejects(read(page, scope));
    assert.deepEqual(sealedRecord(), sealed);
  });
  stop();
  relay.restore();
  route.restore();

  let eventId;
  await launch(async page => {
    await page.getByRole("link", { name: "Thoughts", exact: true }).waitFor();
    const address = new URL(page.url());
    address.hash = "#/capture";
    address.searchParams.set("workspace", other.workspacePublicId);
    await page.goto(address.href);
    await page.getByText("Workspace ID " + other.workspacePublicId, { exact: true }).waitFor();
    await field(page).and(page.locator(":enabled:not([readonly])")).waitFor();
    assert.equal(await field(page).inputValue(), "");
    await checkHidden(page);
    assert.deepEqual(await savedRows(await witness(), other.workspaceId), empty);

    const ack = await withholdCaptureAck(page);
    address.searchParams.set("workspace", scope.workspacePublicId);
    await page.goto(address.href);
    await page.getByText("Workspace ID " + scope.workspacePublicId, { exact: true }).waitFor();
    await pending(page).waitFor();
    assert.deepEqual(await read(page, scope), record);
    assert.deepEqual(await savedRows(await witness(), scope.workspaceId), empty);
    await button(page, "Sync pending thought").click();
    const sent = await Promise.race([ack.promise, delay(30_000, null, { ref: false })]);
    assert.deepEqual(sent, { workspaceId: scope.workspaceId, operationId: record.operationId,
      command: { kind: "capture.create", publicId: record.publicId, body } });
    eventId = await assertCommitted(await witness(), scope, record);
    assert.ok(eventId);
    assert.deepEqual(sealedRecord(), sealed);
    // Terminate the process while its mutation acknowledgement is still withheld.
    stop();
  });
  await launch(async page => {
    await page.getByRole("link", { name: "Thoughts", exact: true }).click();
    await pending(page).waitFor();
    assert.deepEqual(await read(page, scope), record);
    await button(page, "Sync pending thought").click();
    await page.getByText("Capture synced.", { exact: true }).waitFor();
    assert.equal(await pending(page).count(), 0);
    assert.equal(await read(page, scope), null);
    assert.equal(await assertCommitted(await witness(), scope, record), eventId);
    assert.deepEqual(await savedRows(await witness(), other.workspaceId), empty);
    if (!await button(page, "Sign out").isVisible()) await button(page, "More").click();
    await button(page, "Sign out").click();
    await button(page, "Sign in").waitFor();
  });
  assert.ok(relay.evidence().connectionsAfterRestore > 0);
  if (replacement) t.diagnostic("Recovered capture " + record.publicId + ", operation " + record.operationId +
    ", Activity " + eventId + ". One revision-1 capture, one create event, pending slot cleared after replay.");
}

test(upgrade ? "Android preserves and syncs one unsent capture across an in-place package upgrade" :
  "packaged Android opens an offline share as a draft and replays the explicitly saved capture once",
  { timeout: upgrade ? 1_800_000 : 900_000 }, async t => {
    const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
    const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
    assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "klaxon-android-capture-"));
    try {
      await withLocalProvider(async ({ url, adminKey }) => {
        assert.equal(url, "http://127.0.0.1:3230");
        const admin = new ConvexHttpClient(url, { logger: false });
        admin.setAdminAuth(adminKey);
        const username = "android-capture-" + randomUUID();
        const password = randomBytes(24).toString("base64url");
        const owner = await admin.function("auth:enrollWithUsernamePassword", undefined, { username, password });
        const { baseline, replacement } = await capturePackages(root, owner, sdk, java);
        await withEmulator(root, sdk, (adb, bytes) => withLoopbackRelay(3230, relay =>
          withPlannerRoute(adb, route => withPlannerInstall(adb, bytes, baseline, { username, password, owner }, async () => {
            const control = new ConvexHttpClient(url, { logger: false });
            const anonymous = new ConvexHttpClient(url, { logger: false });
            const login = await anonymous.mutation("auth:signInWithUsernamePassword", { username, password });
            assert.ok(login.status === "complete" && login.tokens.userId === owner);
            let tokens = login.tokens;
            control.setAuth(tokens.accessToken);
            // The independent host observer has a short-lived provider bearer, too.
            async function witness() {
              const rotated = await anonymous.mutation("auth:refreshSession", { refreshToken: tokens.refreshToken });
              assert.ok(rotated.kind === "rotated" && rotated.tokens.userId === owner);
              tokens = rotated.tokens;
              control.setAuth(tokens.accessToken);
              return control;
            }
            let failure;
            try {
              const { _id: workspaceId, publicId: workspacePublicId } = await control.mutation("workspaces:ensurePersonal", {});
              const { archive } = await control.query("backups:exportWorkspace", { workspaceId });
              const other = await control.mutation("backups:restoreWorkspace", { archive, operationId: randomUUID() });
              assert.notEqual(other.workspaceId, workspaceId);
              await exercise(adb, bytes, route, relay, { userId: owner, workspaceId, workspacePublicId }, other, witness, replacement, t);
            } catch (error) {
              failure = error;
            }
            try {
              await anonymous.mutation("auth:signOut", { refreshToken: tokens.refreshToken });
            } catch (error) {
              if (failure) throw new AggregateError([failure, error], "Capture check and host sign-out failed");
              throw error;
            }
            if (failure) throw failure;
          }), relay.port)));
      });
    } finally {
      const path = await realpath(root);
      assert.equal(dirname(path), temp);
      assert.match(basename(path), /^klaxon-android-capture-[a-z0-9]+$/i);
      await rm(path, { recursive: true, maxRetries: 12, retryDelay: 250 });
    }
  });
