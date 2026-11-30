import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { dismissFirstBootDialog, focus } from "./android-emulator.mjs";
import { observeV1Freeze } from "./observe-v1-freeze.mjs";
import { verifyV1DisableReboot, withReleasedV1 } from "./android-v1-disable-reboot.mjs";

const legacy = "com.klaxon.app";
const controlTitle = "Freezecontrol";
const frozenTitle = "Freezedeadline";
const guestTime = adb => Number(adb("shell", "date", "+%s%3N"));
const tap = (adb, x, y) => adb("shell", "input", "tap", String(x), String(y));
const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function picker(adb) {
  const file = "/data/local/tmp/klaxon-freeze-picker.xml";
  assert.ok(adb("shell", "uiautomator", "dump", file).includes(file));
  const xml = adb("shell", "cat", file);
  assert.ok(xml.includes('text="Set date and time"') && xml.includes('text="SET"'));
  const fields = [...xml.matchAll(/<node\b[^>]*class="android.widget.EditText"[^>]*>/g)].map(([node]) =>
    /\btext="([^"]*)"/.exec(node)[1]);
  assert.equal(fields.length, 6);
  return fields;
}

function targetFields(time, zone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(time);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

async function wheel(adb, x, up, down, delta) {
  for (let n = 0; n < Math.abs(delta); n++) {
    tap(adb, x, delta < 0 ? up : down);
    await delay(400);
  }
}

function distance(from, to, modulo) {
  const forward = (to - from + modulo) % modulo;
  return forward > modulo / 2 ? forward - modulo : forward;
}

// Use the six displayed native-picker values and verify them after wheel changes.
// The minute wheel can carry into the hour, so re-read the hour before setting it.
export async function armFromPicker(adb, minutes) {
  const zone = adb("shell", "getprop", "persist.sys.timezone");
  let fields = picker(adb);
  const due = Math.floor(guestTime(adb) / 60_000) * 60_000 + minutes * 60_000;
  const want = targetFields(due, zone);
  const actualDay = Date.UTC(+fields[2], month.indexOf(fields[0]), +fields[1]);
  const desiredDay = Date.UTC(+want.year, month.indexOf(want.month), +want.day);
  const days = (desiredDay - actualDay) / 86_400_000;
  assert.ok(Math.abs(days) <= 1, "Expected the editor's initial local day");
  await wheel(adb, 539, 510, 818, days);
  await wheel(adb, 539, 1070, 1384, distance(+fields[4], +want.minute, 60));
  fields = picker(adb);
  await wheel(adb, 328, 1070, 1384, distance(+fields[3], +want.hour, 12));
  fields = picker(adb);
  if (fields[5] !== want.dayPeriod) await wheel(adb, 750, 1070, 1384, want.dayPeriod === "AM" ? -1 : 1);
  fields = picker(adb);
  assert.deepEqual([fields[0], +fields[1], +fields[2], +fields[3], +fields[4], fields[5]],
    [want.month, +want.day, +want.year, +want.hour, +want.minute, want.dayPeriod]);
  tap(adb, 892, 1580); // SET in the native picker
  await delay(800);
  tap(adb, 948, 1820); // ARM in the v1 editor
  const deadline = Date.now() + 20_000;
  do {
    const info = observeV1Freeze(adb);
    if (info.pending.some(item => item.type === "RTC_WAKEUP" && item.dueMs === due)) {
      assert.ok(info.guestMs < due);
      console.log("UI-created exact v1 wakeup", new Date(due).toISOString());
      return due;
    }
    await delay(300);
  } while (Date.now() < deadline);
  assert.fail("v1 did not register the selected wakeup");
}

async function openPicker(adb, title) {
  const shell = (...args) => adb("shell", ...args);
  shell("am", "start", "-W", "--user", "0", "-n", legacy + "/.MainActivity");
  await delay(8000);
  dismissFirstBootDialog(adb);
  assert.ok(focus(adb).includes(legacy + "/"));
  tap(adb, 916, 1834);
  await delay(1000);
  tap(adb, 265, 472);
  await delay(1800);
  shell("input", "text", title);
  if (/\bmInputShown=true\b/.test(shell("dumpsys", "input_method"))) shell("input", "keyevent", "KEYCODE_BACK");
  await delay(700);
  assert.ok(focus(adb).includes(legacy + "/"));
  tap(adb, 320, 966);
  await delay(500);
}

export async function waitForControlPost(adb, due, initialEnqueues) {
  adb("shell", "input", "keyevent", "KEYCODE_HOME");
  while (guestTime(adb) <= due + 25_000) {
    const keys = adb("shell", "cmd", "notification", "list").split(/\r?\n/).filter(key => key.startsWith("0|" + legacy + "|"));
    if (keys.length) {
      assert.equal(keys.length, 1);
      const record = adb("shell", "cmd", "notification", "get", "'" + keys[0] + "'");
      assert.ok(record.includes("android.title=String (" + controlTitle + ")") && record.includes("channel=klaxon-normal"));
      const state = observeV1Freeze(adb);
      assert.equal(state.bufferedEnqueues, initialEnqueues + 1);
      assert.deepEqual(state.pending, []);
      console.log("Enabled v1 control posted", keys[0], "after its verified wakeup", new Date(due).toISOString());
      return;
    }
    await delay(1000);
  }
  assert.fail("No background control notification for the UI-created reminder");
}

export async function verifyArmedFreeze(adb) {
  await openPicker(adb, frozenTitle);
  const due = await armFromPicker(adb, 6);
  const { before, after } = await verifyV1DisableReboot(adb);
  assert.deepEqual(before.pending, [{ type: "RTC_WAKEUP", dueMs: due }]);
  assert.ok(after.guestMs < due, "Unlock must precede the armed instant");
  const anchor = adb("logcat", "-b", "events", "-d", "-v", "epoch", "-s", "am_proc_start")
    .split(/\r?\n/).find(line => line.includes("am_proc_start:"))?.trim();
  assert.ok(anchor, "Expected an event from the new boot");
  let samples = 0;
  for (;;) {
    const state = observeV1Freeze(adb);
    assert.equal(state.bootId, after.bootId);
    assert.equal(state.androidUserState, "RUNNING_UNLOCKED");
    assert.equal(state.uid, before.uid);
    assert.ok(state.stopped && state.enabledSetting === 3 && state.notificationPermission && state.exactAlarmPermission);
    assert.deepEqual(state.pending, []);
    assert.deepEqual(state.processIds, []);
    assert.deepEqual([state.activePosts, state.bufferedEnqueues, state.bufferedProcessStarts], [0, 0, 0]);
    assert.ok(adb("logcat", "-b", "events", "-d", "-v", "epoch", "-s", "am_proc_start").includes(anchor));
    samples++;
    if (state.guestMs > due + 15_000) {
      console.log("Frozen across the armed deadline", new Date(due).toISOString(), "through", new Date(state.guestMs).toISOString(),
        "in", samples, "samples with no v1 process start or notification enqueue.");
      return;
    }
    await delay(1500);
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 3, "Supply the original 0.10.3 Android universal release APK");
  await withReleasedV1(process.argv[2], async adb => {
    adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
    const initial = observeV1Freeze(adb);
    assert.equal(initial.activePosts, 0);
    assert.deepEqual(initial.pending, []);
    await openPicker(adb, controlTitle);
    const control = await armFromPicker(adb, 3);
    await waitForControlPost(adb, control, initial.bufferedEnqueues);
    await verifyArmedFreeze(adb);
  });
}
