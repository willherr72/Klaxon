import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withAndroidFixture } from "../../../spikes/p0/native/android-install.mjs";
import { checkAndroidOwnerCommands, checkOwnerNoteHandoff } from "../android-owner-session/test/android-owner-commands.mjs";
import { dismissFirstBootDialog, focus, serial, tapNode, visibleNodes, withEmulator } from "./android-emulator.mjs";
import { buildSender, selectPlanner, sender } from "./android-share-sender.mjs";

const origin = "https://offline-proof-v2.convex.cloud";
const sideBySide = process.argv.includes("--side-by-side");
const appId = sideBySide ? "com.klaxon.planner" : "dev.klaxon.v2.ownercandidate.doffline_proof_v2";
const activity = "dev.klaxon.v2.ownercandidate.MainActivity";
const taskLink = "klaxon-v2-offline-proof-v2://task/fixture-workspace/fixture-task";
const sha256 = data => createHash("sha256").update(data).digest("hex");

async function signFixture(unsigned, root, sdk, jdk) {
  const buildTools = join(sdk, "build-tools/36.0.0");
  const run = (exe, ...args) => execFileSync(exe, args, { cwd: root, windowsHide: true, stdio: "pipe" });
  const aapt = (...args) => run(join(buildTools, "aapt.exe"), ...args).toString();
  const signer = (...args) => run(join(jdk, "bin/java.exe"), "-jar", join(buildTools, "lib/apksigner.jar"), ...args);
  const badging = aapt("dump", "badging", unsigned);
  assert.equal(/^package: name='([^']+)'/m.exec(badging)?.[1], appId);
  const label = /^application-label:'([^']+)'/m.exec(badging)?.[1];
  assert.ok(label);
  const abi = /^native-code: '([^']+)'\s*$/m.exec(badging)?.[1];
  assert.ok(abi === 'x86_64' || (sideBySide && abi === 'arm64-v8a'), 'Unexpected candidate ABI');
  const manifest = aapt("dump", "xmltree", unsigned, "AndroidManifest.xml");
  assert.match(manifest, /android:allowBackup\(\w+\)=\(type 0x12\)0x0\b/);
  assert.match(manifest, /android:usesCleartextTraffic\(\w+\)=\(type 0x12\)0x0\b/);
  assert.doesNotMatch(manifest, /android:(?:debuggable|testOnly)\(\w+\)=\(type 0x12\)0xffffffff/);

  const bytes = await readFile(unsigned);
  assert.ok(!bytes.includes(Buffer.from("APK Sig Block 42")), "Expected an unsigned candidate without an APK signing block");
  assert.doesNotMatch(aapt("list", unsigned), /^META-INF\/[^/]+\.(?:RSA|DSA|EC|SF)\s*$/im);
  assert.throws(() => signer("verify", unsigned), error => error.status === 1 && /DOES NOT VERIFY/.test(String(error.stderr)));
  const keytool = (...args) => run(join(jdk, "bin/keytool.exe"), ...args);
  const key = ["-keystore", "smoke.p12", "-storetype", "PKCS12", "-alias", "smoke", "-storepass", "fixture-only"];
  keytool("-genkeypair", ...key, "-keyalg", "RSA", "-validity", "1", "-dname", "CN=Disposable Android owner candidate");
  const certificate = sha256(keytool("-exportcert", ...key));
  const apk = join(root, "smoke.apk");
  signer("sign", "--ks", "smoke.p12", "--ks-pass", "pass:fixture-only", "--out", apk, unsigned);
  const verification = signer("verify", "--print-certs", apk).toString();
  assert.deepEqual([...verification.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\w+)\s*$/gm)]
    .map(match => match[1]), [certificate]);
  assert.equal(sha256(await readFile(unsigned)), sha256(bytes));
  return { apk, abi, label, sourceSha256: sha256(bytes), signedSha256: sha256(await readFile(apk)) };
}

async function checkOwnerForm(adb, expectedUsername = "") {
  const end = Date.now() + 90_000;
  let diagnostic;
  do {
    const window = focus(adb);
    if (window.endsWith(" " + appId + "/" + activity + "}")) {
      const nodes = visibleNodes(adb).filter(node => node.includes('package="' + appId + '"'));
      const form = nodes.join("\n");
      const pin = form.includes("Sign in to " + origin + ".");
      const offline = form.includes("Offline. Reconnect to sign in.");
      const inputs = nodes.filter(node => node.includes('class="android.widget.EditText"'));
      const button = nodes.find(node => node.includes('class="android.widget.Button"') && node.includes('text="Sign in"'));
      diagnostic = { pin, offline, inputs: inputs.length, button };
      if (pin && offline && inputs.length === 2 && button &&
          (!expectedUsername || inputs.some(node => node.includes('text="' + expectedUsername + '"')))) {
        assert.ok(inputs.some(node => node.includes('password="true"')));
        assert.ok(button.includes('enabled="false"'), "Offline sign-in should be disabled");
        const pid = adb("shell", "pidof", appId);
        assert.match(pid, /^\d+$/);
        assert.ok(!adb("shell", "cat", "/proc/net/unix").includes("webview_devtools_remote_" + pid));
        return pid;
      }
    } else {
      diagnostic = { window };
      dismissFirstBootDialog(adb, window);
    }
    await delay(400);
  } while (Date.now() < end);
  assert.fail("Could not verify the packaged offline owner form: " + JSON.stringify(diagnostic));
}

test("the Android owner release candidate runs offline in a disposable API 36 emulator", { timeout: 900_000 }, async t => {
  const input = process.env.KLAXON_ANDROID_OWNER_APK;
  const jdk = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(input && jdk, "Set KLAXON_ANDROID_OWNER_APK and KLAXON_ANDROID_FIXTURE_JAVA");
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(join(tmp, "klaxon-android-owner-"));
  try {
    const { apk, abi, label, sourceSha256, signedSha256 } = await signFixture(await realpath(input), root, sdk, jdk);
    t.diagnostic("Unsigned candidate SHA-256 " + sourceSha256);
    t.diagnostic("Disposable signed copy SHA-256 " + signedSha256);
    if (sideBySide) {
      const { verifySideBySide } = await import("./android-side-by-side.mjs");
      assert.equal(label, "Klaxon Planner");
      await withEmulator(root, sdk, (adb, raw) => verifySideBySide(root, adb, raw, process.env.KLAXON_ANDROID_V1_APK,
        exercise => withAndroidFixture(adb, apk, appId, async () => {
          assert.ok(adb("shell", "dumpsys", "package", appId).includes("primaryCpuAbi=" + abi));
          await exercise();
        }, { apkSha256: signedSha256 })));
      return;
    }
    await withEmulator(root, sdk, adb => withAndroidFixture(adb, apk, appId, async () => {
      const info = adb("shell", "dumpsys", "package", appId);
      assert.match(info, /\bprimaryCpuAbi=x86_64\b/);
      const flags = /\bpkgFlags=\[([^\]]+)\]/.exec(info);
      assert.ok(flags, "Expected installed package flags");
      assert.doesNotMatch(flags[1], /\b(?:DEBUGGABLE|TEST_ONLY|ALLOW_BACKUP)\b/);
      assert.throws(() => adb("shell", "run-as", appId, "id"), error =>
        error.status !== 0 && /package not debuggable/i.test(String(error.stdout) + String(error.stderr)));
      assert.equal(adb("reverse", "--list"), "");
      adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
      adb("shell", "wm", "dismiss-keyguard");
      adb("shell", "settings", "put", "system", "screen_off_timeout", "1800000");
      if (process.argv.includes("--note-handoff")) {
        await t.test("the packaged owner WebView opens one exact note in a synthetic Obsidian recipient", () =>
          checkOwnerNoteHandoff({ root, sdk, jdk, adb, appId }));
        assert.ok(!adb("forward", "--list").split(/\r?\n/).some(line => line.startsWith(serial + " ")));
        return;
      }
      await t.test("Android resolves this deployment's task links and plain-text shares to the owner candidate", () => {
        const resolve = (...args) => adb("shell", "cmd", "package", "resolve-activity", "--brief", "--user", "0", ...args, "-p", appId)
          .split(/\r?\n/).at(-1);
        assert.equal(resolve("-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", taskLink),
          appId + "/" + activity, "Expected this deployment's task-link handler");
        for (const uri of ["klaxon-dev://task/a/b", "klaxon-v2-other-fixture://task/a/b", "klaxon-v2-offline-proof-v2://other/a/b"]) {
          assert.doesNotMatch(resolve("-a", "android.intent.action.VIEW", "-d", uri), /dev\.klaxon/);
        }
        assert.match(resolve("-a", "android.intent.action.SEND", "-t", "text/plain"), /\/[^\s]*ShareActivity$/);
        assert.doesNotMatch(resolve("-a", "android.intent.action.SEND", "-t", "image/png"), /dev\.klaxon/);
      });
      await t.test("a cold task link opens the signed-out form and a warm Sharesheet selection preserves it", async () => {
        adb("shell", "am", "start", "-W", "--user", "0", "-a", "android.intent.action.VIEW",
          "-c", "android.intent.category.BROWSABLE", "-d", taskLink);
        const pid = await checkOwnerForm(adb);
        const draft = "SyntheticDraft";
        const deadline = Date.now() + 25_000;
        let focused = false;
        do {
          const window = focus(adb);
          if (window.endsWith(" " + appId + "/" + activity + "}")) {
            const field = visibleNodes(adb).find(node =>
              node.includes('class="android.widget.EditText"') && node.includes('password="false"'));
            if (field?.includes('focused="true"')) { focused = true; break; }
            tapNode(adb, field, window);
          } else {
            dismissFirstBootDialog(adb, window);
          }
          await delay(100);
        } while (Date.now() < deadline);
        assert.ok(focused, "The synthetic username input must have focus before sending text");
        adb("shell", "input", "text", draft);
        assert.equal(await checkOwnerForm(adb, draft), pid);
        const senderApk = await buildSender(root, sdk, jdk);
        assert.equal(adb("shell", "pm", "list", "packages", "-u", sender), "");
        try {
          assert.match(adb("install", "-t", senderApk), /Success/);
          await selectPlanner(adb, "Synthetic-owner-share", label, appId);
          assert.equal(await checkOwnerForm(adb, draft), pid, "Expected the original planner process and username draft");
        } finally {
          if (adb("shell", "pm", "list", "packages", sender) === "package:" + sender) {
            assert.equal(adb("uninstall", sender), "Success");
          }
          assert.equal(adb("shell", "pm", "list", "packages", "-u", sender), "");
        }
        adb("shell", "am", "force-stop", appId);
        adb("shell", "am", "start", "-W", "--user", "0", "-n", appId + "/" + activity);
        assert.notEqual(await checkOwnerForm(adb), pid);
      });
      await t.test("signed-out commands preserve one protected capture across Android process restarts", async check => {
        const { firstPid, rendererPid, secondPid } = await checkAndroidOwnerCommands({ root, sdk, jdk, adb, appId });
        check.diagnostic(`Capture stored in PID ${firstPid}, renderer commands checked in PID ${rendererPid}, capture recovered in PID ${secondPid}`);
      });
      assert.ok(!adb("forward", "--list").split(/\r?\n/).some(line => line.startsWith(serial + " ")));
    }, { apkSha256: signedSha256 }));
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), tmp);
    assert.match(basename(root), /^klaxon-android-owner-[a-z0-9]+$/i);
    await rm(root, { recursive: true, maxRetries: 12, retryDelay: 250 });
  }
});
