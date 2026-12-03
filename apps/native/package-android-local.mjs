// Builds the Planner candidate for one deployment and signs it with this machine's Android debug key, so a phone
// can install it beside the released app and try a change before a release is cut. The result is not shippable:
// releases come from the Planner prerelease workflow and the production certificate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { androidOwnerPackage } from "./package-android-planner.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const java = process.env.JAVA_HOME;
assert.ok(java, "Set JAVA_HOME to JDK 17");
const sdk = process.env.ANDROID_HOME ?? join(process.env.LOCALAPPDATA ?? homedir(), "Android/Sdk");
const profile = androidOwnerPackage(process.env.KLAXON_PLANNER_ORIGIN);
const output = join(repo, "apps/native/src-tauri/target/android-owner-session", profile.directory);
const executable = name => process.platform === "win32" ? name + ".exe" : name;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", windowsHide: true, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} failed`);
}

run(process.execPath, [join(repo, "apps/native/package-android-planner.mjs"), "--target", "aarch64", "--allow-gradle-downloads"]);

// Android's standard debug identity. One key per machine lets each new test build install over the previous one.
const keystore = join(homedir(), ".android/debug.keystore");
if (!existsSync(keystore)) {
  await mkdir(dirname(keystore), { recursive: true });
  run(join(java, "bin", executable("keytool")), ["-genkeypair", "-keystore", keystore, "-storepass", "android", "-keypass", "android",
    "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000", "-dname", "CN=Android Debug,O=Android,C=US"]);
}
const signed = join(output, "klaxon-planner-local-test.apk");
const apksigner = join(sdk, "build-tools/36.0.0", process.platform === "win32" ? "apksigner.bat" : "apksigner");
run(apksigner, ["sign", "--ks", keystore, "--ks-pass", "pass:android", "--key-pass", "pass:android", "--ks-key-alias", "androiddebugkey",
  "--out", signed, join(output, "klaxon-planner-aarch64-unsigned.apk")], { env: { ...process.env, JAVA_HOME: java }, shell: process.platform === "win32" });
run(apksigner, ["verify", signed], { env: { ...process.env, JAVA_HOME: java }, shell: process.platform === "win32" });
console.log(`${signed}\nInstalls as ${profile.applicationId}, beside the released Klaxon Planner.`);
