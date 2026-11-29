import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeV1Freeze } from "./observe-v1-freeze.mjs";

// Relevant rows from the synthetic 0.10.3 rehearsal, with unrelated Android rows omitted.
const rebooted = {
  bootId: "dcb31df2-614d-457f-8670-50e0c0732939", time: "1795903638000", user: "RUNNING_UNLOCKED",
  uidRow: "package:com.klaxon.app uid:10217",
  pkg: "User 0: installed=true stopped=false notLaunched=false enabled=0 instant=false\n" +
    "android.permission.POST_NOTIFICATIONS: granted=true\nandroid.permission.USE_EXACT_ALARM: granted=true",
  ps: "UID   PID NAME\n10217   2198 com.klaxon.app\n1000 681 system_server",
  alarm: "ELAPSED #9: Alarm{5ad338b type 3 origWhen 337326 whenElapsed 337326 com.google.android.gms}", notifications: "",
  events: "1795903374.027 681 714 I am_proc_start: [0,2198,10217,com.klaxon.app,broadcast," +
    "{com.klaxon.app/app.tauri.notification.LocalNotificationRestoreReceiver}]",
};

test("an empty notification list and no enqueue can coincide with re-enabled, running v1", () => {
  const state = summarizeV1Freeze(rebooted);
  assert.deepEqual([state.pending.length, state.activePosts, state.bufferedEnqueues], [0, 0, 0]);
  assert.deepEqual([state.stopped, state.enabledSetting, state.processIds, state.bufferedProcessStarts],
    [false, 0, [2198], 1]);
});

test("extracts the scheduled RTC instant from an active alarm and excludes historical receiver mentions", () => {
  const receiver = "com.klaxon.app/app.tauri.notification.TimedNotificationPublisher";
  const record = { ...rebooted, alarm: "RTC_WAKEUP #8: Alarm{a5947c type 0 origWhen 1795903260000 whenElapsed 318514 com.klaxon.app}\n" +
    "    tag=*walarm*:" + receiver + "\nTop Alarms:\n    *walarm*:" + receiver };
  assert.deepEqual(summarizeV1Freeze(record).pending, [{ type: "RTC_WAKEUP", dueMs: 1795903260000 }]);
  assert.throws(() => summarizeV1Freeze({ ...record, alarm: "" }), /usable AlarmManager dump/);
  assert.throws(() => summarizeV1Freeze({ ...record, alarm: rebooted.alarm + "\ntag=*walarm*:" + receiver }), /header/);
});
