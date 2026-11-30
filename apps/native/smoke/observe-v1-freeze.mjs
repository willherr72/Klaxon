// Inside a withEmulator callback, call observeV1Freeze(adb) before freeze, after
// disablement, after unlock, and after crossing the actual pending alarm deadline.
// Each call reads the already-owned guest. The caller controls its lifecycle.
import assert from "node:assert/strict";

const app = "com.klaxon.app";
const receiver = app + "/app.tauri.notification.TimedNotificationPublisher";

export function summarizeV1Freeze({ bootId, time, user, uidRow, pkg, ps, alarm, notifications, events }) {
  assert.match(bootId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  assert.match(time, /^\d{13}$/);
  const uid = /^package:com\.klaxon\.app uid:(\d+)$/.exec(uidRow)?.[1];
  assert.ok(uid, "Expected an installed v1 package for Android user 0");
  const state = /^\s*User 0: [^\r\n]*\binstalled=true\b[^\r\n]*\bstopped=(true|false)\b[^\r\n]*\benabled=(\d+)\b/m.exec(pkg);
  assert.ok(state, "Missing v1 user 0 package state");
  assert.match(ps, /^UID\s+PID\s+NAME\b/m);
  const lines = alarm.split(/\r?\n/).map(line => line.trim());
  assert.ok(lines.some(line => /^(?:RTC|ELAPSED)(?:_WAKEUP)? #\d+: Alarm\{/.test(line)),
    "No active Android alarms found to establish a usable AlarmManager dump");
  const pending = [];
  for (const [index, line] of lines.entries()) {
    if (line !== "tag=*walarm*:" + receiver && line !== "tag=*alarm*:" + receiver) continue;
    const entry = /^(RTC(?:_WAKEUP)?) #\d+: Alarm\{.*?\borigWhen (\d+) .* com\.klaxon\.app\}$/.exec(lines[index - 1]);
    assert.ok(entry, "Unrecognized v1 pending alarm header");
    pending.push({ type: entry[1], dueMs: Number(entry[2]) });
  }
  const seen = events.split(/\r?\n/).filter(line => /,com\.klaxon\.app[,:]/.test(line));
  return {
    bootId, guestMs: Number(time), androidUserState: user, uid: Number(uid),
    stopped: state[1] === "true", enabledSetting: Number(state[2]),
    notificationPermission: pkg.includes("android.permission.POST_NOTIFICATIONS: granted=true"),
    exactAlarmPermission: pkg.includes("android.permission.USE_EXACT_ALARM: granted=true"),
    processIds: ps.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .filter(([owner]) => owner === uid).map(([, pid]) => Number(pid)),
    pending, activePosts: notifications.split(/\r?\n/).filter(key => key.startsWith("0|" + app + "|")).length,
    bufferedProcessStarts: seen.filter(line => line.includes("am_proc_start:")).length,
    bufferedEnqueues: seen.filter(line => line.includes("notification_enqueue:")).length,
  };
}

export function observeV1Freeze(adb) {
  const shell = (...args) => adb("shell", ...args);
  const bootId = shell("cat", "/proc/sys/kernel/random/boot_id");
  const evidence = summarizeV1Freeze({
    bootId, time: shell("date", "+%s%3N"), user: shell("am", "get-started-user-state", "0"),
    uidRow: shell("pm", "list", "packages", "-U", "--user", "0", app),
    pkg: shell("dumpsys", "package", app), ps: shell("ps", "-A", "-n", "-o", "UID,PID,NAME"),
    alarm: shell("dumpsys", "alarm"), notifications: shell("cmd", "notification", "list"),
    events: adb("logcat", "-b", "events", "-d", "-v", "epoch", "-s", "am_proc_start", "notification_enqueue"),
  });
  assert.equal(shell("cat", "/proc/sys/kernel/random/boot_id"), bootId, "Guest rebooted during the observation");
  return evidence;
}
