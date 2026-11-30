import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { dismissFirstBootDialog, focus, tapNode, visibleNodes } from "./android-emulator.mjs";

const legacy = "com.klaxon.app";
const planner = "com.klaxon.planner";
const legacySha256 = "82e4dd04331109e279972c9e108d57a47009aa7c30082ec7a2e4b67f93269162";
const scheme = "klaxon-planner-offline-proof-v2";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// v1's WebView does not reliably expose its text to UIAutomator. Compare the
// rendered glyphs on the fixed-size guest, trimming uniform padding so a row
// shifting a pixel vertically does not change its fingerprint.
function glyphs(image, [left, top, right, bottom]) {
  const rows = [];
  for (let y = top; y < bottom; y++) {
    const row = new Uint8Array(right - left);
    for (let x = left; x < right; x++) {
      const start = (image.width * y + x) * 4;
      const [r, g, b] = image.data.subarray(start, start + 3);
      row[x - left] = Math.max(r, g, b) > 115 ? 1 : 0;
    }
    rows.push(row);
  }
  const start = rows.findIndex(row => row.some(Boolean));
  const end = rows.findLastIndex(row => row.some(Boolean));
  assert.ok(start >= 0 && end - start > 12, "Expected visible v1 data in the selected crop");
  return sha256(Buffer.concat(rows.slice(start, end + 1)));
}

export async function verifySideBySide(root, adb, raw, v1Apk, withPlanner) {
  assert.ok(v1Apk, "Set KLAXON_ANDROID_V1_APK to the retained v1 0.10.3 APK");
  assert.equal(sha256(await readFile(v1Apk)), legacySha256);
  const shell = (...args) => adb("shell", ...args);
  const listing = app => shell("pm", "list", "packages", "-U", "--user", "0", app);
  const uid = app => {
    const line = listing(app);
    assert.ok(line.startsWith("package:" + app + " uid:"));
    const id = / uid:(\d+)$/.exec(line)?.[1];
    assert.ok(id);
    return id;
  };
  const tap = async (x, y) => {
    const window = focus(adb);
    assert.ok(window.includes(legacy + "/"), "Expected the v1 foreground window, saw " + window);
    shell("input", "tap", String(x), String(y));
    await delay(600);
  };
  const launch = async () => {
    shell("am", "force-stop", legacy);
    shell("am", "start", "-W", "--user", "0", "-n", legacy + "/.MainActivity");
    await delay(3000);
    dismissFirstBootDialog(adb);
    await snapshot("v1-launched", [], ["reminders"]);
  };
  const snapshot = async (name, boxes, expected) => {
    const path = join(root, name + ".png");
    const reader = fileURLToPath(new URL("./android-v1-screen-text.ps1", import.meta.url));
    const deadline = Date.now() + 45_000;
    let text;
    do {
      const bytes = raw(["exec-out", "screencap", "-p"]);
      await writeFile(path, bytes);
      text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", reader, path], { encoding: "utf8", windowsHide: true }).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (expected.every(word => text.includes(word))) {
        const image = PNG.sync.read(bytes);
        assert.equal(image.width, 1080);
        assert.equal(image.height, 1920);
        return boxes.map(box => glyphs(image, box));
      }
      await delay(300);
    } while (Date.now() < deadline);
    assert.fail("Unexpected v1 screen " + name + ": " + text);
  };
  async function readV1(phase) {
    await launch();
    await tap(775, 1835); // Thoughts
    const thoughts = await snapshot(phase + "-thoughts", [[40, 552, 325, 620], [40, 696, 325, 764]],
      ["offlinecanary", "secondcanary"]);
    assert.notEqual(thoughts[0], thoughts[1]);
    await tap(1026, 1836); // Settings
    await tap(250, 960); // Sync
    const [deviceId] = await snapshot(phase + "-ids", [[121, 1382, 932, 1441]], ["enablesync", "copy", "irohnode"]);
    return { thoughts, deviceId };
  }

  assert.equal(listing(legacy), "");
  assert.equal(listing(planner), "");
  assert.match(adb("install", v1Apk), /Success/);
  shell("pm", "grant", "--user", "0", legacy, "android.permission.POST_NOTIFICATIONS");
  const v1Uid = uid(legacy);
  shell("input", "keyevent", "KEYCODE_WAKEUP");
  shell("wm", "dismiss-keyguard");
  shell("settings", "put", "system", "screen_off_timeout", "1800000");
  dismissFirstBootDialog(adb);
  await launch();
  await tap(775, 1835);
  await snapshot("v1-thoughts", [], ["searchthoughts"]);
  for (const thought of ["offlinecanary", "secondcanary"]) {
    await tap(265, 234);
    await delay(1800);
    shell("input", "text", thought);
    shell("input", "keyevent", "KEYCODE_ENTER");
    await delay(600);
  }
  // Enter can already dismiss the keyboard. Cold launch to close either editor
  // state before navigating to Settings, and verify both saves reached disk.
  await launch();
  await tap(775, 1835);
  await snapshot("v1-seeded", [], ["offlinecanary", "secondcanary"]);
  await tap(1026, 1836);
  await tap(250, 960);
  await tap(168, 990); // Enable sync to create the guest's public node identity.
  const baseline = await readV1("before");
  console.log("Before installation, v1 UID", v1Uid, "has two saved Thoughts and a public device UUID", baseline);

  async function checkInstalledPlanner() {
    const v2Uid = uid(planner);
    assert.notEqual(v2Uid, v1Uid);
    assert.equal(uid(legacy), v1Uid);
    console.log("Both installed: v1 UID", v1Uid, "and Planner UID", v2Uid);
    const component = planner + "/dev.klaxon.v2.ownercandidate.MainActivity";
    const home = shell("cmd", "package", "resolve-activity", "--brief", "--user", "0",
      "-a", "android.intent.action.MAIN", "-c", "android.intent.category.HOME").split(/\r?\n/).at(-1);
    assert.match(home, /^[\w.]+\//);
    shell("input", "keyevent", "KEYCODE_HOME");
    await delay(1500);
    assert.ok(focus(adb).includes(home.split("/")[0] + "/"), "Expected Android Home before opening All apps");
    shell("input", "swipe", "540", "1650", "540", "280", "350");
    const deadline = Date.now() + 30_000;
    let opened = false;
    while (!opened && Date.now() < deadline) {
      const window = focus(adb);
      const nodes = visibleNodes(adb);
      const icon = name => nodes.find(node => node.includes('text="' + name + '"') || node.includes('content-desc="' + name + '"'));
      if (window.includes(home.split("/")[0] + "/") && icon("Klaxon") && icon("Klaxon Planner")) {
        opened = tapNode(adb, icon("Klaxon Planner"), window);
      }
      if (!opened) await delay(300);
    }
    assert.ok(opened, "Expected separate Klaxon and Klaxon Planner icons in Android All apps");
    await snapshot("planner-launcher", [], ["offlineproofv2convexcloud", "reconnecttosignin"]);
    assert.ok(focus(adb).includes(component));
    console.log("Android All apps showed both names and opened Planner from its icon.");
    shell("am", "force-stop", "--user", "0", planner);
    const link = scheme + "://task/fixture-workspace/fixture-task";
    assert.equal(shell("cmd", "package", "resolve-activity", "--brief", "--user", "0", "-a",
      "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", link).split(/\r?\n/).at(-1), component);
    shell("am", "force-stop", "--user", "0", legacy);
    shell("pm", "disable-user", "--user", "0", legacy);
    assert.equal(shell("pm", "list", "packages", "-d", "--user", "0", legacy), "package:" + legacy);
    shell("am", "start", "-W", "--user", "0", "-a", "android.intent.action.VIEW", "-d", link);
    await snapshot("planner-owner", [], ["offlineproofv2convexcloud", "reconnecttosignin"]);
    assert.ok(focus(adb).includes(planner + "/"));
    console.log("Pinned offline form opened in Planner PID", shell("pidof", planner));
  }

  let plannerFailure;
  try {
    await withPlanner(checkInstalledPlanner);
  } catch (error) {
    // Record what survived removal even if a separate Planner UI check failed.
    plannerFailure = error;
  }

  assert.equal(listing(planner), "");
  assert.equal(uid(legacy), v1Uid);
  shell("pm", "enable", "--user", "0", legacy);
  const restored = await readV1("after");
  assert.deepEqual(restored, baseline);
  console.log("Rollback restored v1 under its original UID with both Thought bodies and the public device UUID unchanged.");
  if (plannerFailure) throw plannerFailure;
}
