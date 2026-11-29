import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { focus } from "./android-emulator.mjs";

export const sender = "dev.klaxon.fixture.sharesender";

// A separate, permissionless caller supplies a nested Intent to the system Sharesheet.
export async function buildSender(root, sdk, jdk) {
  const cwd = join(root, "sender");
  await mkdir(cwd);
  const run = (exe, ...args) => execFileSync(exe, args, { cwd, windowsHide: true });
  const java = tool => join(jdk, "bin", tool + ".exe");
  const buildTools = join(sdk, "build-tools/36.0.0");
  const android = join(sdk, "platforms/android-36/android.jar");
  await writeFile(join(cwd, "Share.java"), `package ${sender};
import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.service.chooser.ChooserResult;
public final class Share extends Activity {
  static volatile ComponentName chosen;
  public static final class Result extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
      ChooserResult result = intent.getParcelableExtra(Intent.EXTRA_CHOOSER_RESULT, ChooserResult.class);
      chosen = result != null ? result.getSelectedComponent()
        : intent.getParcelableExtra(Intent.EXTRA_CHOSEN_COMPONENT, ComponentName.class);
    }
  }
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    if (state == null) {
      Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, getIntent().getStringExtra("fixtureText"));
      PendingIntent callback = PendingIntent.getBroadcast(this, 0, new Intent(this, Result.class),
        PendingIntent.FLAG_ONE_SHOT | PendingIntent.FLAG_MUTABLE);
      startActivityForResult(Intent.createChooser(send, null, callback.getIntentSender()), 1);
    }
  }
  @Override protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request, result, data);
    finish();
  }
}`);
  await writeFile(join(cwd, "AndroidManifest.xml"), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${sender}">
  <uses-sdk android:minSdkVersion="36" android:targetSdkVersion="36" />
  <application android:testOnly="true">
    <activity android:name=".Share" android:exported="true" />
    <receiver android:name=".Share$Result" android:exported="false" />
  </application>
  <instrumentation android:name=".ShareChooserProbe" android:targetPackage="${sender}" />
</manifest>`);
  const probe = fileURLToPath(new URL("./ShareChooserProbe.java", import.meta.url));
  const classes = join(cwd, ...sender.split("."));
  run(java("javac"), "--release", "8", "-cp", android, "-d", cwd, "Share.java", probe);
  run(java("java"), "-cp", join(buildTools, "lib/d8.jar"), "com.android.tools.r8.D8",
    "--min-api", "36", "--lib", android, "--output", cwd,
    ...["Share.class", "Share$Result.class", "ShareChooserProbe.class"].map(name => join(classes, name)));
  run(join(buildTools, "aapt2.exe"), "link", "-I", android, "--manifest", "AndroidManifest.xml", "-o", "unsigned.apk");
  run(java("jar"), "uf", "unsigned.apk", "classes.dex");
  run(join(buildTools, "zipalign.exe"), "-f", "4", "unsigned.apk", "aligned.apk");
  run(java("keytool"), "-genkeypair", "-keystore", "sender.p12", "-storetype", "PKCS12", "-storepass",
    "fixture-only", "-keypass", "fixture-only", "-alias", "sender", "-dname", "CN=Test sender", "-keyalg", "RSA", "-validity", "2");
  run(java("java"), "-jar", join(buildTools, "lib/apksigner.jar"), "sign", "--ks", "sender.p12",
    "--ks-pass", "pass:fixture-only", "--out", "sender.apk", "aligned.apk");
  return join(cwd, "sender.apk");
}

export async function selectPlanner(adb, text, label, appId) {
  assert.match(text, /^[A-Za-z0-9-]+$/);
  assert.match(label, /^[A-Za-z0-9 -]+$/);
  assert.match(appId, /^[a-z0-9._]+$/);
  const result = "/data/local/tmp/klaxon-share-" + randomUUID();
  try {
    // Android supplies UiAutomation only to a watched instrumentation. Keep the
    // guest watcher alive while the host polls through its bounded ADB connection.
    adb("shell", "am", "instrument", "-w", "--user", "0", "-e", "text", text,
      "-e", "label", "'" + label + "'", "-e", "appId", appId, sender + "/.ShareChooserProbe",
      "</dev/null", ">" + result, "2>&1", "&");
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const output = adb("shell", "cat", result);
      assert.doesNotMatch(output, /INSTRUMENTATION_FAILED|INSTRUMENTATION_ABORTED|INSTRUMENTATION_RESULT: failure=/, output);
      const code = /^INSTRUMENTATION_CODE: (-?\d+)/m.exec(output);
      if (code) {
        assert.equal(code[1], "-1", output);
        assert.ok(output.includes("INSTRUMENTATION_RESULT: selected=" + appId + "/"), output);
        assert.ok(focus(adb).includes(" " + appId + "/"), "Expected the chosen planner to have focus");
        console.log("Android Sharesheet selected", label, "in", appId);
        return;
      }
      await delay(400);
    }
    assert.fail("Expected selection of " + label + " from Android Sharesheet. " + focus(adb));
  } finally {
    adb("shell", "am", "force-stop", "--user", "0", sender);
    adb("shell", "rm", "-f", result);
  }
}
