// Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17 and run with node on the Windows Android builder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appId, packageAndroidDevelopment } from "../package-android-development.mjs";
import { withEmulator } from "./android-emulator.mjs";

const testId = appId + ".receipttest";

export async function packageDriver(root, sdk, java, target, driverClass = "ReceiptInstrumentation", driverId = testId) {
  const driver = fileURLToPath(new URL("../android-development/test/art/" + driverClass + ".java", import.meta.url));
  const work = join(root, driverClass);
  const classes = join(work, "classes");
  await mkdir(classes, { recursive: true });
  const bin = name => join(java, "bin", name + ".exe");
  const tools = join(sdk, "build-tools/36.0.0");
  const android = join(sdk, "platforms/android-36/android.jar");
  const run = (exe, ...args) => execFileSync(exe, args, { cwd: work, windowsHide: true });
  const app = join(root, "apps/native/src-tauri/gen/android/app");
  const targetClasses = join(app, "build/intermediates/javac/x86_64Debug/compileX86_64DebugJavaWithJavac/classes");
  // Only the driver goes into this dex. All model/store bytecode must resolve from the packaged target.
  run(bin("javac"), "--release", "17", "-cp", android + ";" + targetClasses, "-d", classes, driver);
  run(bin("jar"), "cf", "driver.jar", "-C", classes, ".");
  run(bin("java"), "-cp", join(tools, "lib/d8.jar"), "com.android.tools.r8.D8", "--min-api", "36",
    "--lib", android, "--classpath", targetClasses, "--output", work, "driver.jar");
  await writeFile(join(work, "AndroidManifest.xml"), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${driverId}">
  <uses-sdk android:minSdkVersion="36" android:targetSdkVersion="36" />
  <application android:testOnly="true" android:debuggable="true" />
  <instrumentation android:name="${appId}.${driverClass}" android:targetPackage="${appId}" />
</manifest>`);
  run(join(tools, "aapt2.exe"), "link", "-I", android, "--manifest", "AndroidManifest.xml", "-o", "driver.apk");
  run(bin("jar"), "uf", "driver.apk", "classes.dex");
  run(join(tools, "zipalign.exe"), "-f", "4", "driver.apk", "aligned.apk");
  // Re-sign copies with one disposable key, independent of the builder's debug signing configuration.
  run(bin("keytool"), "-genkeypair", "-keystore", "fixture.p12", "-storetype", "PKCS12",
    "-storepass", "fixture-only", "-keypass", "fixture-only", "-alias", "fixture", "-dname", "CN=Receipt fixture",
    "-keyalg", "RSA", "-keysize", "2048", "-validity", "2");
  for (const [input, output] of [[target, "target.apk"], ["aligned.apk", "test.apk"]]) {
    run(bin("java"), "-jar", join(tools, "lib/apksigner.jar"), "sign", "--ks", "fixture.p12",
      "--ks-pass", "pass:fixture-only", "--out", output, input);
  }

  return [join(work, "target.apk"), join(work, "test.apk")];
}

export function exerciseReceipts(adb, apks) {
  for (const apk of apks) assert.match(adb("install", "-t", apk), /Success/);
  const pids = new Set();
  for (const phase of ["consume", "replay", "unavailable"]) {
    const output = adb("shell", "am", "instrument", "-w", "-r", "-e", "phase", phase,
      testId + "/" + appId + ".ReceiptInstrumentation");
    const pattern = phase === "consume" ? /^INSTRUMENTATION_STATUS: receipt=committed-(\d+)$/m
      : new RegExp("^INSTRUMENTATION_RESULT: receipt=" + phase + "-(\\d+)$", "m");
    const pid = pattern.exec(output)?.[1];
    assert.ok(pid, output);
    assert.match(output, phase === "consume" ? /Process crashed/ : /INSTRUMENTATION_CODE: -1/, output);
    assert.ok(!pids.has(pid), "expected a new Android process");
    pids.add(pid);
    adb("shell", "am", "force-stop", appId);
    assert.equal(adb("shell", "sh", "-c", "'pidof " + appId + " || true'"), "");
    if (phase === "consume") {
      for (const ledger of ["fixture-claims", "fixture-lost-claims"]) {
        assert.equal(adb("shell", "run-as", appId, "stat", "-c", "%s", "no_backup/" + ledger), "64");
      }
    }
    console.log(phase + " passed in " + appId + " PID " + pid);
  }
}

export async function runInstrumentation(driverClass, driverId, exercise) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "p6art-"));
  try {
    const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
    const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
    assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
    const target = await packageAndroidDevelopment(root, "syntheticreceiptfixture", sdk, java);
    const apks = await packageDriver(root, sdk, java, target, driverClass, driverId);
    await withEmulator(root, sdk, adb => exercise(adb, apks));
  } finally {
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^p6art-[a-z0-9]+$/i);
    await rm(path, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
}

if (import.meta.main) await runInstrumentation("ReceiptInstrumentation", testId, exerciseReceipts);
