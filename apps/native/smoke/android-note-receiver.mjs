import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const recipient = "md.obsidian";

// Only installed on our new offline emulator, after establishing that this package is absent.
async function packageReceiver(root, sdk, jdk) {
  const cwd = join(root, "receiver");
  await mkdir(cwd);
  const run = (exe, ...args) => execFileSync(exe, args, { cwd, windowsHide: true });
  const java = tool => join(jdk, "bin", tool + ".exe");
  const tools = join(sdk, "build-tools/36.0.0");
  const android = join(sdk, "platforms/android-36/android.jar");
  await writeFile(join(cwd, "Receive.java"), `package md.obsidian;
import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import java.io.DataOutputStream;
import java.nio.charset.StandardCharsets;
public final class Receive extends Activity {
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    try (DataOutputStream out = new DataOutputStream(openFileOutput("received", MODE_PRIVATE))) {
      Intent call = getIntent();
      int grants = call.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
          | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
      int count = getPreferences(MODE_PRIVATE).getInt("calls", 0) + 1;
      if (!getPreferences(MODE_PRIVATE).edit().putInt("calls", count).commit()) throw new IllegalStateException();
      String evidence = call.getAction() + "\\n" + call.getPackage() + "\\n" + call.getDataString() + "\\n"
          + grants + "\\n" + (call.getExtras() == null ? 0 : call.getExtras().size()) + "\\n"
          + (call.getClipData() != null) + "\\n" + count;
      out.write(evidence.getBytes(StandardCharsets.UTF_8));
    } catch (Exception e) { throw new IllegalStateException(e); }
    finish();
  }
}`);
  await writeFile(join(cwd, "AndroidManifest.xml"), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="md.obsidian">
    <uses-sdk android:minSdkVersion="36" android:targetSdkVersion="36"/>
    <application android:debuggable="true" android:testOnly="true">
      <activity android:name=".Receive" android:exported="true">
        <intent-filter><action android:name="android.intent.action.VIEW"/>
          <category android:name="android.intent.category.DEFAULT"/><category android:name="android.intent.category.BROWSABLE"/>
          <data android:scheme="obsidian" android:host="klaxon-open"/>
        </intent-filter>
      </activity>
    </application>
  </manifest>`);
  run(java("javac"), "--release", "8", "-cp", android, "Receive.java");
  run(java("java"), "-cp", join(tools, "lib/d8.jar"), "com.android.tools.r8.D8", "--min-api", "36", "--lib", android, "--output", cwd, "Receive.class");
  run(join(tools, "aapt2.exe"), "link", "-I", android, "--manifest", "AndroidManifest.xml", "-o", "unsigned.apk");
  run(java("jar"), "uf", "unsigned.apk", "classes.dex");
  run(join(tools, "zipalign.exe"), "-f", "4", "unsigned.apk", "aligned.apk");
  run(java("keytool"), "-genkeypair", "-keystore", "receiver.p12", "-storetype", "PKCS12", "-storepass", "fixture-only",
    "-keypass", "fixture-only", "-alias", "receiver", "-dname", "CN=Offline fixture", "-keyalg", "RSA", "-validity", "2");
  run(java("java"), "-jar", join(tools, "lib/apksigner.jar"), "sign", "--ks", "receiver.p12", "--ks-pass", "pass:fixture-only", "--out", "receiver.apk", "aligned.apk");
  return join(cwd, "receiver.apk");
}

export async function withNoteReceiver(root, sdk, jdk, adb, action) {
  const installed = () => adb("shell", "pm", "list", "packages", "-u", "--user", "0", recipient);
  assert.equal(installed(), "", "Expected no existing Obsidian package in the disposable emulator");
  const apk = await packageReceiver(root, sdk, jdk);
  try {
    assert.match(adb("install", "-t", apk), /Success/);
    assert.match(adb("shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.VIEW",
      "-d", "obsidian://klaxon-open"), /md\.obsidian\/\.Receive/);
    await action();
  } finally {
    if (installed() === "package:" + recipient) assert.equal(adb("uninstall", recipient), "Success");
    assert.equal(installed(), "");
  }
}

export async function verifyNoteDelivery(adb, deviceVault, notePath) {
  let delivered = "";
  for (let i = 0; i < 18; i++) {
    delivered = adb("shell", "run-as", recipient, "sh", "-c", "'if test -f files/received; then cat files/received; fi'");
    if (delivered.split(/\r?\n/).length >= 7) break;
    await delay(500);
  }
  assert.deepEqual(delivered.split(/\r?\n/), [
    "android.intent.action.VIEW", recipient,
    "obsidian://klaxon-open?vault=" + encodeURIComponent(deviceVault) + "&file=" + encodeURIComponent(notePath),
    "0", "0", "false", "1", // URI grants, extras, ClipData, and number of deliveries.
  ]);
}
