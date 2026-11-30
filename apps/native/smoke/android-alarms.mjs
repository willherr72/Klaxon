import assert from "node:assert/strict";
import { appId } from "../package-android-development.mjs";
import { runInstrumentation } from "./android-receipts.mjs";

const driver = "AlarmInstrumentation";
const testId = appId + ".alarmtest";

export function exerciseAlarms(adb, apks) {
  for (const apk of apks) assert.match(adb("install", "-t", apk), /Success/);
  const permission = "android.permission.POST_NOTIFICATIONS";
  const manifest = adb("shell", "dumpsys", "package", appId);
  assert.doesNotMatch(manifest, /android\.permission\.(SCHEDULE_EXACT_ALARM|USE_EXACT_ALARM|USE_FULL_SCREEN_INTENT)/);
  adb("shell", "pm", "grant", appId, permission);
  const ledger = "no_backup/native-reminder-fire-receipts-v1";
  const run = (phase, ...args) => adb("shell", "am", "instrument", "-w", "-r",
    "-e", "phase", phase, ...args, testId + "/" + appId + "." + driver);
  let deadPid, deadDue, revokedDue;
  for (const phase of ["current", "edited", "released", "scope", "revoked", "denied", "permission-denied", "channel",
    "death", "restart", "lost-ledger"]) {
    const due = phase === "restart" ? deadDue : phase === "permission-denied" ? revokedDue : null;
    const output = run(phase, ...(due ? ["-e", "deadDue", due] : []));
    if (phase === "death") {
      const match = /^INSTRUMENTATION_STATUS: armed=(\d+)-(\d+)$/m.exec(output);
      assert.ok(match, output);
      [, deadPid, deadDue] = match;
      assert.match(output, /Process crashed/);
      console.log("Killed target PID " + deadPid + " after arming and before delivery");
      continue;
    }
    if (phase === "denied") {
      const match = /^INSTRUMENTATION_STATUS: revoking=(\d+)-(\d+)$/m.exec(output);
      assert.ok(match, output);
      revokedDue = match[2];
      assert.match(adb("shell", "dumpsys", "package", appId), /POST_NOTIFICATIONS: granted=false/);
      if (output.includes("Process crashed")) {
        console.log("OS killed armed target PID " + match[1] + " on notification permission revocation");
        continue;
      }
    }
    assert.match(output, /INSTRUMENTATION_CODE: -1/, output);
    const result = /^INSTRUMENTATION_RESULT: alarm=(.+)$/m.exec(output)?.[1];
    const expected = phase === "current" ? "current active=1 duplicate-after-dismissal=0 receipts=1"
      : phase === "restart" ? "restart active=0 receipts=1" : phase + " active=0 new-receipts=0";
    assert.equal(result, expected);
    if (phase === "permission-denied") adb("shell", "pm", "grant", appId, permission);
    if (phase === "restart") {
      const pid = /^INSTRUMENTATION_RESULT: pid=(\d+)$/m.exec(output)?.[1];
      assert.ok(pid && pid !== deadPid, "expected a new process");
    }
    if (phase !== "lost-ledger") assert.equal(adb("shell", "run-as", appId, "stat", "-c", "%s", ledger), "64");
    console.log(result);
  }
}

if (import.meta.main) await runInstrumentation(driver, testId, exerciseAlarms);
