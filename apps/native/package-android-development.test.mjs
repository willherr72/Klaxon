import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appId, pinnedAndroidDeployment } from "./package-android-development.mjs";
import { initAndroidProject, plannerIntentFilters } from "./android-build.mjs";
import { androidOwnerPackage, ownerAndroidManifest, ownerAndroidSettings } from "./package-android-planner.mjs";

test("a fresh Gradle cache requires explicit dependency resolution for a CI build", async t => {
  const scratch = await mkdtempDisposable(join(tmpdir(), "klaxon-gradle-mode-"));
  t.after(() => scratch.remove());
  const project = join(scratch.path, "gen/android");
  const cache = join(scratch.path, "cache");
  await mkdir(join(project, "gradle/wrapper"), { recursive: true });
  await writeFile(join(project, "gradle/wrapper/gradle-wrapper.properties"), "distributionUrl=https://example.invalid/gradle-8.14.3-bin.zip");
  // Tauri generates a batch wrapper on Windows and a shell wrapper elsewhere; each forwards its arguments once.
  const windows = process.platform === "win32";
  const forward = windows ? "GradleWrapperMain %*" : 'exec "$JAVACMD" "$@"';
  const wrapper = join(project, windows ? "gradlew.bat" : "gradlew");
  await writeFile(wrapper, forward);
  const init = () => {};
  await assert.rejects(initAndroidProject(scratch.path, init, { GRADLE_USER_HOME: cache }), { code: "ENOENT" });
  assert.equal(await readFile(wrapper, "utf8"), forward);
  await initAndroidProject(scratch.path, init, { GRADLE_USER_HOME: cache }, { allowGradleDownloads: true });
  assert.doesNotMatch(await readFile(wrapper, "utf8"), /--offline/);
  assert.match(await readFile(wrapper, "utf8"), /--init-script/);
  const bin = join(cache, "wrapper/dists/gradle-8.14.3-bin/fixture/gradle-8.14.3/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, windows ? "gradle.bat" : "gradle"), "");
  await writeFile(wrapper, forward);
  await initAndroidProject(scratch.path, init, { GRADLE_USER_HOME: cache });
  assert.ok((await readFile(wrapper, "utf8")).startsWith(forward + " --offline "));
  // The Klaxon Planner launcher icon replaces Tauri's placeholder, as an adaptive icon on the planner's dark surface.
  const res = join(project, "app/src/main/res");
  assert.deepEqual(await readFile(join(res, "mipmap-xxxhdpi/ic_launcher.png")),
    await readFile(new URL("./android-launcher/res/mipmap-xxxhdpi/ic_launcher.png", import.meta.url)));
  assert.match(await readFile(join(res, "mipmap-anydpi-v26/ic_launcher.xml"), "utf8"), /@mipmap\/ic_launcher_foreground/);
  assert.match(await readFile(join(res, "values/ic_launcher_background.xml"), "utf8"), /#141519/);
});

test("each canonical Android origin has its own install and output, with exact HTTPS and WSS", () => {
  assert.equal(pinnedAndroidDeployment(undefined), undefined);
  for (const slug of ["1", "con", "first-synthetic", "firstsynthetic"]) {
    const origin = `https://${slug}.convex.cloud`;
    assert.deepEqual(pinnedAndroidDeployment(origin), {
      origin, directory: "d" + slug, applicationId: appId + ".d" + slug.replaceAll("-", "_"),
      connections: `ipc: http://ipc.localhost ${origin} wss://${slug}.convex.cloud`,
    });
  }
});

test("a pinned Android package rejects alternate origins and any fixture account", () => {
  const origin = "https://first-synthetic.convex.cloud";
  for (const invalid of [origin + "/", origin + ":443", origin + "/path", "HTTPS://first-synthetic.convex.cloud",
    "https://first_synthetic.convex.cloud", "http://127.0.0.1:3230", "https://user@first-synthetic.convex.cloud",
    `https://${"a".repeat(64)}.convex.cloud`]) {
    assert.throws(() => pinnedAndroidDeployment(invalid));
  }
  for (const owner of ["", "fixture"]) assert.throws(() => pinnedAndroidDeployment(origin, owner));
});

test("Android owner packages isolate each pinned deployment from the Development installation", () => {
  for (const slug of ["first-synthetic", "firstsynthetic", "1", "con"]) {
    const origin = `https://${slug}.convex.cloud`;
    const owner = androidOwnerPackage(origin);
    assert.deepEqual(owner, {
      applicationId: "dev.klaxon.v2.ownercandidate.d" + slug.replaceAll("-", "_"),
      directory: "for-" + slug, origin, taskScheme: "klaxon-v2-" + slug,
    });
    assert.notEqual(owner.applicationId, pinnedAndroidDeployment(origin).applicationId);
  }
  for (const origin of [undefined, "", "http://127.0.0.1:3230", "https://first.convex.cloud/",
    "https://first.convex.cloud?pin=second", "https://first.convex.cloud:443", "https://first_second.convex.cloud"]) {
    assert.throws(() => androidOwnerPackage(origin));
  }
});

test("owner packaging preserves deterministic Android upgrade settings and its API 26 floor", () => {
  assert.deepEqual(ownerAndroidSettings("0.1.0"), { minSdkVersion: 26, versionCode: 1000 });
  const settings = { "version-code": 47001, "min-sdk-version": 28, debugApplicationIdSuffix: ".debug" };
  assert.deepEqual(ownerAndroidSettings("0.1.0", settings), {
    versionCode: 47001, minSdkVersion: 28, debugApplicationIdSuffix: ".debug",
  });
  assert.equal(ownerAndroidSettings("0.1.1", { minSdkVersion: 24 }).minSdkVersion, 26);
  for (const invalid of [{ versionCode: 0 }, { versionCode: 2_100_000_001 }, { minSdkVersion: -1 },
    { autoIncrementVersionCode: true }, { "auto-increment-version-code": true },
    { minSdkVersion: 28, "min-sdk-version": 27 }, { versionCode: 47001, "version-code": 2 }]) {
    assert.throws(() => ownerAndroidSettings("0.1.0", invalid));
  }
});

test('owner manifest routes only its pinned task scheme to main and plain text to the chooser receiver', () => {
  const template = '<manifest><application android:usesCleartextTraffic="true"><activity android:name=".MainActivity" android:launchMode="singleTask"></activity></application></manifest>';
  const profile = androidOwnerPackage('https://first-synthetic.convex.cloud');
  const xml = ownerAndroidManifest(template, profile);
  const [main, share] = [...xml.matchAll(/<activity\b[\s\S]*?<\/activity>/g)].map(match => match[0]);
  assert.match(main, /android:scheme="klaxon-v2-first-synthetic" android:host="task" android:pathPrefix="\/"/);
  assert.match(main, /android.intent.action.VIEW/);
  assert.doesNotMatch(main, /android.intent.action.SEND/);
  assert.match(share, /android:name="\.ShareActivity"/);
  assert.match(share, /android.intent.action.SEND/);
  assert.match(share, /android:mimeType="text\/plain"/);
  assert.doesNotMatch(xml, /klaxon-dev|SEND_MULTIPLE|usesCleartextTraffic="true"/);
  // The owner planner notifies for reminders itself, so it asks for that once.
  assert.equal(xml.split('android.permission.POST_NOTIFICATIONS').length, 2);
  assert.doesNotMatch(ownerAndroidManifest(template, androidOwnerPackage('https://second-fixture.convex.cloud')), /klaxon-v2-first-synthetic/);
});

test("historical Development packages without a chooser receiver keep SEND and VIEW on MainActivity", () => {
  const original = '<activity android:name=".MainActivity" android:launchMode="singleTask"></activity>';
  const xml = plannerIntentFilters(original, "klaxon-dev", false);
  assert.equal(xml.match(/<activity\b/g).length, 1);
  assert.match(xml, /android.intent.action.SEND/);
  assert.match(xml, /android.intent.action.VIEW/);
  assert.match(xml, /android:scheme="klaxon-dev"/);
  assert.doesNotMatch(xml, /ShareActivity/);
});
