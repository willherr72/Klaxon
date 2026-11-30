import assert from "node:assert/strict";
import { appId } from "../../package-android-development.mjs";
import { runInstrumentation } from "../../smoke/android-receipts.mjs";

const driver = "PendingCaptureInstrumentation";
const testId = appId + ".capturetest";
await runInstrumentation(driver, testId, (adb, apks) => {
  for (const apk of apks) assert.match(adb("install", "-t", apk), /Success/);
  const result = adb("shell", "am", "instrument", "-w", testId + "/" + appId + "." + driver);
  assert.match(result, /^INSTRUMENTATION_RESULT: pendingCapture=passed$/m, result);
  assert.match(result, /INSTRUMENTATION_CODE: -1/, result);
});
