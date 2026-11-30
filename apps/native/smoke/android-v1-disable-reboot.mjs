import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withEmulator } from "./android-emulator.mjs";
import { observeV1Freeze } from "./observe-v1-freeze.mjs";

const legacy = "com.klaxon.app";
const legacySha256 = "82e4dd04331109e279972c9e108d57a47009aa7c30082ec7a2e4b67f93269162";

function checkFrozen(state, uid) {
  assert.equal(state.uid, uid);
  assert.equal(state.stopped, true);
  assert.equal(state.enabledSetting, 3);
  assert.deepEqual(state.processIds, []);
  assert.deepEqual(state.pending, []);
  assert.equal(state.activePosts, 0);
}

export async function verifyV1DisableReboot(adb) {
  const shell = (...args) => adb("shell", ...args);
  const before = observeV1Freeze(adb);
  console.log("Before freeze", before);
  assert.equal(before.androidUserState, "RUNNING_UNLOCKED");
  assert.equal(before.stopped, false);
  assert.ok([0, 1].includes(before.enabledSetting));
  shell("am", "force-stop", "--user", "0", legacy);
  assert.equal(shell("pm", "disable-user", "--user", "0", legacy), "Package com.klaxon.app new state: disabled-user");
  const immediate = observeV1Freeze(adb);
  checkFrozen(immediate, before.uid);
  console.log("Disabled before reboot", immediate);

  // The handler markers only drain eligible work. Give delayed package settings
  // writes time to become eligible, then sync the guest filesystem.
  await delay(30_000);
  for (const handler of ["wait-for-handler", "wait-for-background-handler"]) {
    const result = shell("cmd", "package", handler, "--timeout", "15000");
    assert.doesNotMatch(result, /timed? out|timeout|error|unknown/i);
  }
  shell("sync");
  checkFrozen(observeV1Freeze(adb), before.uid);
  adb("reboot");
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    try {
      if (shell("getprop", "sys.boot_completed") === "1" && shell("cat", "/proc/sys/kernel/random/boot_id") !== before.bootId) break;
    } catch { /* The owned AVD transport disappears during reboot. */ }
    await delay(750);
  }
  assert.equal(shell("getprop", "sys.boot_completed"), "1");
  shell("input", "keyevent", "KEYCODE_WAKEUP");
  shell("wm", "dismiss-keyguard");
  assert.match(shell("dumpsys", "connectivity"), /Active default network: (?:none|null)/);
  const after = observeV1Freeze(adb);
  console.log("After reboot and unlock", after);
  assert.notEqual(after.bootId, before.bootId);
  assert.equal(after.androidUserState, "RUNNING_UNLOCKED");
  checkFrozen(after, before.uid);
  assert.equal(after.bufferedProcessStarts, 0);
  assert.equal(after.bufferedEnqueues, 0);
  return { before, after };
}

export async function withReleasedV1(apk, exercise) {
  assert.equal(createHash("sha256").update(await readFile(apk)).digest("hex"), legacySha256);
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-v1-disable-"));
  try {
    await withEmulator(root, join(process.env.LOCALAPPDATA, "Android/Sdk"), async adb => {
      assert.equal(adb("shell", "pm", "list", "packages", "-u", "--user", "0", legacy), "");
      assert.match(adb("install", apk), /Success/);
      adb("shell", "pm", "grant", "--user", "0", legacy, "android.permission.POST_NOTIFICATIONS");
      adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
      adb("shell", "wm", "dismiss-keyguard");
      adb("shell", "am", "start", "-W", "--user", "0", "-n", legacy + "/.MainActivity");
      await exercise(adb);
    });
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-v1-disable-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 3, "Supply the original 0.10.3 Android universal release APK");
  await withReleasedV1(process.argv[2], verifyV1DisableReboot);
}
