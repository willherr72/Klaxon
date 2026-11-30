import assert from "node:assert/strict";
import { initAndroidProject, plannerIntentFilters, prepareAndroidBuild } from "./android-build.mjs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { recordAssets, verifyAssets } from "./asset-manifest.mjs";
import { developmentOrigin } from "../web/build-config.mjs";
import { hostedProviderConnections } from "../../spikes/p0/build-policy.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const p0 = "spikes/p0/native";
export const appId = "dev.klaxon.v2.androiddevelopment";

export function pinnedAndroidDeployment(origin, owner) {
  if (origin === undefined) return undefined;
  assert.equal(owner, undefined, "Pinned Android requires interactive sign-in");
  developmentOrigin("development", origin);
  const slug = new URL(origin).hostname.split(".")[0];
  return { origin, connections: hostedProviderConnections(origin), directory: "d" + slug,
    applicationId: appId + ".d" + slug.replaceAll("-", "_") };
}

export async function packageAndroidDevelopment(root, owner, sdk, java, {
  sourceRoot = repo, androidHome = join(root, "android-build-home"), versionCode, target = "x86_64", pinnedOrigin,
} = {}) {
  assert.equal(process.platform, "win32");
  assert.ok(target === "aarch64" || target === "x86_64", "Expected --target aarch64 or x86_64");
  if (owner !== undefined) assert.match(owner, /^[a-z0-9]+$/);
  const pinned = pinnedAndroidDeployment(pinnedOrigin, owner ?? process.env.KLAXON_ANDROID_FIXTURE_OWNER);
  const { native, rust, run, tauri, env } = await prepareAndroidBuild(root, sourceRoot, sdk, java, androidHome, {
    ...(owner !== undefined && { KLAXON_ANDROID_FIXTURE_OWNER: owner }),
    ...(pinned && { KLAXON_ANDROID_DEVELOPMENT_ORIGIN: pinned.origin }),
  });
  const web = join(sourceRoot, "apps/web");
  const dist = join(rust, "android-dist");
  run(web, "node_modules/vite/bin/vite.js", "build", "--mode",
    pinned ? "native-android-development-pinned" : "native-development", "--outDir", dist);
  const assets = join(native, "asset-manifest.json");
  await recordAssets(dist, assets);
  await verifyAssets(dist, assets);
  const configPath = join(rust, "tauri.conf.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  if (versionCode !== undefined) {
    assert.ok(Number.isInteger(versionCode) && versionCode > 0 && versionCode <= 2_100_000_000);
    config.bundle.android = { ...config.bundle.android, versionCode };
  }
  config.identifier = appId;
  config.productName = "Klaxon v2 Android Development";
  config.build = { frontendDist: "android-dist" };
  config.app.windows[0].create = false;
  config.app.security.csp = "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'none'; "
    + "connect-src " + (pinned?.connections ?? "ipc: http://ipc.localhost http://127.0.0.1:3230 ws://127.0.0.1:3230");
  await writeFile(configPath, JSON.stringify(config));
  const gradle = await initAndroidProject(rust, tauri, env);
  // Upgrade rehearsals can stage a historical checkout with self-contained provider sources.
  const providerFiles = await readdir(join(sourceRoot, p0, "packaged-session"));
  const sharedProvider = providerFiles.includes("SessionProviderPlugin.kt");
  for (const [source, dest] of [
    ...(sharedProvider ? [
      ["packaged-session/SessionProviderPlugin.kt", "dev/klaxon/p0native/SessionProviderPlugin.kt"],
      ["android-session/src/main/java/dev/klaxon/p0session/KeystoreSessionStore.java", "dev/klaxon/p0session/KeystoreSessionStore.java"],
    ] : []),
    ["packaged-session/LocalProviderPlugin.kt", "dev/klaxon/p0native/LocalProviderPlugin.kt"],
    ["android-session/src/main/java/dev/klaxon/p0session/FixtureStore.java", "dev/klaxon/p0session/FixtureStore.java"],
  ]) {
    const path = join(gradle, "app/src/main/java", dest);
    await mkdir(dirname(path), { recursive: true });
    await copyFile(join(sourceRoot, p0, source), path);
  }
  const androidMain = join(gradle, "app/src/main");
  const development = join(sourceRoot, "apps/native/android-development");
  const packageDir = join(androidMain, "java", ...appId.split("."));
  await copyFile(join(development, "MainActivity.kt"), join(packageDir, "MainActivity.kt"));
  // Historical upgrade baselines predate the Java 17 scheduling model.
  const sources = await readdir(development, { withFileTypes: true });
  for (const entry of sources.filter(entry => entry.isFile() && ["PlannerIntents.kt", "ShareSlot.kt", "ObsidianNote.kt", "WorkspaceDocuments.kt"].includes(entry.name))) {
    await copyFile(join(development, entry.name), join(packageDir, entry.name));
  }
  const shareActivity = sources.some(entry => entry.isFile() && entry.name === "ShareActivity.kt");
  if (shareActivity) await copyFile(join(development, "ShareActivity.kt"), join(packageDir, "ShareActivity.kt"));
  const javaSources = sources.filter(entry => entry.isFile() && entry.name.endsWith(".java"));
  if (javaSources.length) {
    for (const { name } of javaSources) {
      await copyFile(join(development, name), join(packageDir, name));
    }
    const appScript = join(gradle, "app/build.gradle.kts");
    let build = await readFile(appScript, "utf8");
    if (pinned) {
      // Keep the Java namespace and JNI registrations stable. Android installs each origin separately.
      const id = `applicationId = "${appId}"`;
      assert.ok(build.includes(id));
      build = build.replace(id, `applicationId = "${pinned.applicationId}"`);
    }
    assert.match(build, /jvmTarget = "1\.8"/);
    await writeFile(appScript, build.replace('jvmTarget = "1.8"', 'jvmTarget = "17"') + `
android.compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
dependencies {
    implementation("com.fasterxml.jackson.core:jackson-databind:2.15.3")
}
`);
  }
  const manifest = join(androidMain, "AndroidManifest.xml");
  let xml = await readFile(manifest, "utf8");
  if (pinned) {
    assert.match(xml, /android:usesCleartextTraffic="[^"]+"/);
    xml = xml.replace(/android:usesCleartextTraffic="[^"]+"/, 'android:usesCleartextTraffic="false"');
    xml = xml.replace(/\s+android:allowBackup="[^"]+"/, "").replace(/<application\b/,
      '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />\n    <application android:allowBackup="false"');
  } else if (javaSources.some(entry => entry.name === "AndroidReminderAlarms.java")) {
    assert.match(xml, /<application\b/);
    xml = xml.replace(/<application\b/,
      '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n    <application');
  }
  await writeFile(manifest, plannerIntentFilters(xml, "klaxon-dev", shareActivity));
  tauri("android", "build", "--ci", "--debug", "--target", target, "--split-per-abi", "--apk",
    "--features", pinned ? "android-pinned-provider" : "android-development", "--", "--locked", "--offline");
  const flavor = target === "aarch64" ? "arm64" : "x86_64";
  const apk = join(gradle, "app/build/outputs/apk", flavor, "debug", `app-${flavor}-debug.apk`);
  await access(apk);
  return apk;
}

if (import.meta.main) {
  assert.equal(process.platform, "win32", "Run this build on the cached Windows Android builder");
  const { values: { target, "pinned-origin": pinnedOrigin } } = parseArgs({ options: {
    target: { type: "string", default: "x86_64" }, "pinned-origin": { type: "string" },
  } });
  const pinned = pinnedAndroidDeployment(pinnedOrigin, process.env.KLAXON_ANDROID_FIXTURE_OWNER);
  const java = process.env.KLAXON_ANDROID_FIXTURE_JAVA;
  assert.ok(java, "Set KLAXON_ANDROID_FIXTURE_JAVA to a cached JDK 17");
  const sdk = join(process.env.LOCALAPPDATA, "Android/Sdk");
  const output = join(repo, "apps/native/src-tauri/target", ...(pinned
    ? ["android-development-pinned", pinned.directory] : ["android-development"]));
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "klaxon-android-"));
  const staged = join(output, basename(root) + ".tmp");
  try {
    const built = await packageAndroidDevelopment(root, undefined, sdk, java, { target, pinnedOrigin });
    const apk = join(output, `klaxon-v2-development-${target}-debug.apk`);
    await mkdir(output, { recursive: true });
    await copyFile(built, staged);
    await rename(staged, apk);
    console.log(apk);
  } finally {
    const resolved = await realpath(root);
    assert.equal(resolved, root);
    assert.equal(dirname(resolved), temp);
    assert.match(basename(resolved), /^klaxon-android-[a-z0-9]+$/i);
    await rm(resolved, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    await rm(staged, { force: true });
  }
}
