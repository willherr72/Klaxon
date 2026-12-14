import assert from "node:assert/strict";
import { constants } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { androidVersionCode } from "../../scripts/release-check.mjs";
import { hostedProviderConnections } from "../../spikes/p0/build-policy.mjs";
import { requireDeploymentOrigin } from "../web/build-config.mjs";
import { initAndroidProject, plannerIntentFilters, prepareAndroidBuild } from "./android-build.mjs";
import { recordAssets, verifyAssets } from "./asset-manifest.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const namespace = "dev.klaxon.v2.ownercandidate";
const p0 = "spikes/p0/native";

export function androidOwnerPackage(origin, { sideBySide = false } = {}) {
  requireDeploymentOrigin(origin, "KLAXON_PLANNER_ORIGIN");
  const slug = new URL(origin).hostname.split(".")[0];
  if (sideBySide) {
    return { origin, taskScheme: "klaxon-planner-" + slug, applicationId: "com.klaxon.planner", directory: "side-by-side/for-" + slug };
  }
  return { origin, taskScheme: "klaxon-v2-" + slug, applicationId: namespace + ".d" + slug.replaceAll("-", "_"), directory: "for-" + slug };
}

export function ownerAndroidSettings(version, settings = {}) {
  const { "min-sdk-version": minimumAlias, "version-code": codeAlias, ...android } = settings;
  assert.ok(minimumAlias === undefined || android.minSdkVersion === undefined, "Duplicate Android minimum SDK setting");
  assert.ok(codeAlias === undefined || android.versionCode === undefined, "Duplicate Android version code setting");
  const minimum = android.minSdkVersion ?? minimumAlias ?? 26;
  assert.ok(Number.isSafeInteger(minimum) && minimum > 0, "Expected a positive Android minimum SDK");
  // The sealed store uses java.nio.file and the session decoder uses java.util.Base64.
  return { ...android, minSdkVersion: Math.max(26, minimum), versionCode: androidVersionCode(version, settings) };
}

/**
 * What reminder alerts need from Android: to notify, to ring at the exact minute, and to be started again after a
 * restart. Exact alarms come with the app from Android 13 (USE_EXACT_ALARM, for apps whose purpose is reminding);
 * on Android 12 the owner can withdraw them, and Settings in the app shows that.
 */
export const alertPermissions = [
  '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
  '<uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />',
  '<uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32" />',
  '<uses-permission android:name="android.permission.USE_EXACT_ALARM" />',
];
/** The actions after which Android has dropped the app's alarm, so it must be armed again. */
export const alertRearmActions = ['BOOT_COMPLETED', 'MY_PACKAGE_REPLACED', 'TIME_SET'];
// Not exported: only Android itself and this app's own alarm and notification buttons reach it.
const alertReceiver = `<receiver android:name="dev.klaxon.v2.alerts.AlertReceiver" android:exported="false">
            <intent-filter>
${alertRearmActions.map(action => `                <action android:name="android.intent.action.${action}" />`).join("\n")}
            </intent-filter>
        </receiver>`;

// Tauri's generated FileProvider defaults to the entire cache and external storage.
export const plannerUpdatePaths = `<paths>
    <cache-path name="updates" path="planner-updates/" />
</paths>`;

export function ownerAndroidManifest(manifest, profile) {
  assert.match(manifest, /android:usesCleartextTraffic="[^"]+"/);
  assert.match(manifest, /<application\b/);
  assert.equal(manifest.split("</application>").length, 2);
  if (profile.applicationId === "com.klaxon.planner") {
    manifest = manifest.replace(/<application\b/, `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />
    <queries>
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <data android:mimeType="application/vnd.android.package-archive" />
        </intent>
    </queries>
    <application`);
  }
  return plannerIntentFilters(manifest
    .replace("</application>", `    ${alertReceiver}\n    </application>`)
    .replace(/<application\b/, alertPermissions.join("\n    ") + "\n    <application")
    .replace(/\s*<!-- AndroidTV support -->/, "")
    .replace(/\s*<uses-feature\b[^>]*android:name="android\.software\.leanback"[^>]*\/>/g, "")
    .replace(/\s*<category\s+android:name="android\.intent\.category\.LEANBACK_LAUNCHER"\s*\/>/g, "")
    .replace(/android:usesCleartextTraffic="[^"]+"/, 'android:usesCleartextTraffic="false"')
    .replace(/\s+android:allowBackup="[^"]+"/, "").replace(/<application\b/,
      '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n    <application android:allowBackup="false"'), profile.taskScheme, true);
}

async function build(root, profile, target, sdk, java, { sideBySide, skipReleaseLint, allowGradleDownloads, releaseLintReport }) {
  await copyFile(join(repo, "rust-toolchain.toml"), join(root, "rust-toolchain.toml"));
  const { native, rust, run, tauri, env } = await prepareAndroidBuild(root, repo, sdk, java,
    join(root, "android-home"), {
      KLAXON_PLANNER_ORIGIN: profile.origin,
      KLAXON_PLANNER_SIDE_BY_SIDE: sideBySide ? "1" : "0",
      CARGO_TARGET_DIR: join(repo, "apps/native/src-tauri/target"),
      RUSTUP_AUTO_INSTALL: "0",
    });
  const dist = join(rust, "android-dist");
  run(join(repo, "apps/web"), "node_modules/vite/bin/vite.js", "build", "--mode", "native-android-owner",
    "--outDir", dist);
  const assets = join(native, "asset-manifest.json");
  await recordAssets(dist, assets);
  await verifyAssets(dist, assets);

  const configPath = join(rust, "tauri.conf.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.identifier = namespace;
  config.productName = sideBySide ? "Klaxon Planner" : "Klaxon Planner Candidate";
  config.build = { frontendDist: "android-dist" };
  config.app.windows = [{ label: "main", title: "Klaxon", create: false }];
  config.app.security.csp = "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; connect-src "
    + hostedProviderConnections(profile.origin);
  config.bundle.android = ownerAndroidSettings(config.version, config.bundle.android);
  await writeFile(configPath, JSON.stringify(config));
  const gradle = await initAndroidProject(rust, tauri, env, { allowGradleDownloads });
  if (target === "aarch64" && !skipReleaseLint) {
    const lintHook = await readFile(join(repo, "apps/native/planner-release-source-lint.gradle"), "utf8");
    await appendFile(join(gradle, "fixture.init.gradle"), "\n" + lintHook);
  }
  const main = join(gradle, "app/src/main");
  for (const [source, pkg] of [
    ["apps/native/android-owner-session/MainActivity.kt", "dev/klaxon/v2/ownercandidate"],
    ["apps/native/android-owner-session/PlannerUpdate.kt", "dev/klaxon/v2/ownercandidate"],
    ["apps/native/android-development/ObsidianNote.kt", "dev/klaxon/v2/notes"],
    ["apps/native/android-owner-session/ExternalLink.kt", "dev/klaxon/v2/links"],
    ["apps/native/android-development/WorkspaceDocuments.kt", "dev/klaxon/v2/documents"],
    ["apps/native/android-development/ShareSlot.kt", "dev/klaxon/v2/intents"],
    ["apps/native/android-development/PlannerIntents.kt", "dev/klaxon/v2/intents"],
    ["apps/native/android-development/ProtectedCapture.java", "dev/klaxon/v2/capture"],
    ["apps/native/android-owner-session/OwnerSessionPlugin.kt", "dev/klaxon/v2/ownersession"],
    ...["AlertBook.java", "AlertStore.java", "Alerts.java", "AlertReceiver.java", "OwnerAlertsPlugin.kt"]
      .map(name => ["apps/native/android-owner-session/alerts/" + name, "dev/klaxon/v2/alerts"]),
    [p0 + "/packaged-session/SessionProviderPlugin.kt", "dev/klaxon/p0native"],
    [p0 + "/android-session/src/main/java/dev/klaxon/p0session/KeystoreSessionStore.java", "dev/klaxon/p0session"],
  ]) {
    const dest = join(main, "java", pkg);
    await mkdir(dest, { recursive: true });
    await copyFile(join(repo, source), join(dest, basename(source)));
  }
  const scriptPath = join(gradle, "app/build.gradle.kts");
  const script = await readFile(scriptPath, "utf8");
  const id = `applicationId = "${namespace}"`;
  assert.ok(script.includes(id), "Expected the generated candidate namespace");
  assert.match(script, /jvmTarget = "1\.8"/);
  const candidateScript = script.replace(id, `applicationId = "${profile.applicationId}"`)
    .replace('jvmTarget = "1.8"', 'jvmTarget = "17"') + `
android.ndkVersion = "27.1.12297006"
android.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
dependencies {
    // The alert book reads and writes JSON with the library Tauri's own Android code already packages, at its version.
    implementation("com.fasterxml.jackson.core:jackson-databind:2.15.3")
}
`;
  await writeFile(scriptPath, candidateScript + (skipReleaseLint ? "\nandroid.lint.checkReleaseBuilds = false\n" : ""));
  // The Rust bridge loads the Kotlin plugin and calls its native methods by name.
  await writeFile(join(gradle, "app/owner-session.pro"),
    "-keep class dev.klaxon.v2.ownersession.OwnerSessionPlugin { *; }\n"
    + "-keep class dev.klaxon.v2.ownercandidate.OwnerNotePlugin { *; }\n"
    + "-keep class dev.klaxon.v2.ownercandidate.OwnerIntentsPlugin { *; }\n"
    + "-keep class dev.klaxon.v2.intents.ShareArgs { *; }\n"
    + "-keep class dev.klaxon.v2.alerts.OwnerAlertsPlugin { *; }\n"
    + "-keep class dev.klaxon.v2.alerts.AlertArgs { *; }\n"
    + "-keepclassmembers class * { @app.tauri.annotation.Command <methods>; }\n");
  const manifestPath = join(main, "AndroidManifest.xml");
  const manifest = await readFile(manifestPath, "utf8");
  await writeFile(manifestPath, ownerAndroidManifest(manifest, profile));
  if (sideBySide) {
    await writeFile(join(main, "res/xml/file_paths.xml"), plannerUpdatePaths);
  }
  await writeFile(join(main, "res/values/klaxon_task.xml"),
    `<resources><string name="klaxon_task_scheme" translatable="false">${profile.taskScheme}</string></resources>`);
  // The status bar icon of a reminder's notification.
  await mkdir(join(main, "res/drawable"), { recursive: true });
  await copyFile(join(repo, "apps/native/android-owner-session/alerts/res/drawable/ic_klaxon_alert.xml"),
    join(main, "res/drawable/ic_klaxon_alert.xml"));

  tauri("android", "build", "--ci", "--target", target, "--split-per-abi", "--apk",
    "--features", "android-owner-session", "--", "--locked", "--offline");
  if (releaseLintReport) {
    await copyFile(join(gradle, "android-release-lint.xml"), releaseLintReport, constants.COPYFILE_EXCL);
  }
  const flavor = target === "aarch64" ? "arm64" : "x86_64";
  return join(gradle, "app/build/outputs/apk", flavor, "release", `app-${flavor}-release-unsigned.apk`);
}

if (import.meta.main) {
  const { values: { target, "side-by-side": sideBySide, "skip-release-lint": skipReleaseLint,
    "release-lint-report": releaseLintReport, "allow-gradle-downloads": allowGradleDownloads } } = parseArgs({ options: {
    target: { type: "string", default: "aarch64" },
    "side-by-side": { type: "boolean", default: false },
    "skip-release-lint": { type: "boolean", default: false },
    "release-lint-report": { type: "string" },
    "allow-gradle-downloads": { type: "boolean", default: false },
  } });
  assert.ok(!(allowGradleDownloads && skipReleaseLint), "A build with Gradle downloads must run release lint");
  if (releaseLintReport !== undefined) assert.ok(releaseLintReport && target === "aarch64" && !skipReleaseLint,
    "An arm64 release lint report requires a full arm64 build");
  assert.ok(["aarch64", "x86_64"].includes(target), "Choose aarch64 or x86_64");
  // The release package comes from the Windows builder. Other hosts build the separately installed candidate for local testing.
  assert.ok(process.platform === "win32" || !sideBySide, "Use the cached Windows Android builder for the side-by-side package");
  const profile = androidOwnerPackage(process.env.KLAXON_PLANNER_ORIGIN, { sideBySide });
  const java = process.env.JAVA_HOME;
  assert.ok(java, "Set JAVA_HOME to the cached JDK 17");
  const sdk = process.env.ANDROID_HOME ?? join(process.env.LOCALAPPDATA ?? homedir(), "Android/Sdk");
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-owner-apk-"));
  const output = join(repo, "apps/native/src-tauri/target/android-owner-session", profile.directory);
  const staged = join(output, basename(root) + ".tmp");
  try {
    if (skipReleaseLint) console.log("Android release lint is skipped for this offline build.");
    const built = await build(root, profile, target, sdk, java, { sideBySide, skipReleaseLint, allowGradleDownloads, releaseLintReport });
    const apk = join(output, `klaxon-planner-${target}-unsigned.apk`);
    await mkdir(output, { recursive: true });
    await copyFile(built, staged);
    await rename(staged, apk);
    console.log(apk);
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^klaxon-owner-apk-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    await rm(staged, { force: true });
  }
}
