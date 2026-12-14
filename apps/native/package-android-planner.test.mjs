import assert from "node:assert/strict";
import test from "node:test";
import { alertPermissions, androidOwnerPackage, ownerAndroidManifest, plannerUpdatePaths } from "./package-android-planner.mjs";

test("only the installed Planner can request installation and share its cached updates", () => {
  const template = '<application android:usesCleartextTraffic="true"><activity android:launchMode="singleTask"></activity></application>';
  const origin = "https://offline-proof-v2.convex.cloud";
  const stable = ownerAndroidManifest(template, androidOwnerPackage(origin, { sideBySide: true }));
  const candidate = ownerAndroidManifest(template, androidOwnerPackage(origin));
  const install = '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />';
  assert.equal(stable.split(install).length, 2);
  assert.ok(stable.indexOf(install) < stable.indexOf("<application"));
  assert.match(stable, /<queries>\s*<intent>\s*<action android:name="android.intent.action.VIEW" \/>\s*<data android:mimeType="application\/vnd.android.package-archive" \/>/);
  assert.doesNotMatch(candidate, /REQUEST_INSTALL_PACKAGES|application\/vnd.android.package-archive/);
  assert.equal(plannerUpdatePaths.replace(/\s+</g, "<"), '<paths><cache-path name="updates" path="planner-updates/" /></paths>');
});

test("the owner planner keeps the phone launcher and omits the template's Android TV registration", () => {
  const template = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-feature android:name="android.software.leanback" android:required="false" />
    <application android:usesCleartextTraffic="true">
      <activity android:name=".MainActivity" android:launchMode="singleTask">
        <intent-filter>
          <action android:name="android.intent.action.MAIN" />
          <category android:name="android.intent.category.LAUNCHER" />
          <category android:name="android.intent.category.LEANBACK_LAUNCHER" />
        </intent-filter>
      </activity>
    </application>
  </manifest>`;
  const profile = androidOwnerPackage("https://offline-proof-v2.convex.cloud", { sideBySide: true });
  const xml = ownerAndroidManifest(template, profile);
  assert.match(xml, /android\.intent\.category\.LAUNCHER"/);
  assert.doesNotMatch(xml, /android\.intent\.category\.LEANBACK_LAUNCHER|android\.software\.leanback/);
});

test("the owner planner declares what reminder alerts need and one closed receiver for them", () => {
  const xml = ownerAndroidManifest(`<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:usesCleartextTraffic="true">
      <activity android:name=".MainActivity" android:launchMode="singleTask"></activity>
    </application>
  </manifest>`, androidOwnerPackage("https://offline-proof-v2.convex.cloud"));
  // Each permission once, before the application.
  for (const permission of alertPermissions) {
    assert.equal(xml.split(permission).length, 2, permission);
    assert.ok(xml.indexOf(permission) < xml.indexOf("<application"));
  }
  assert.deepEqual(Array.from(xml.matchAll(/android\.permission\.([A-Z_]+)"/g), match => match[1]).sort(),
    ["ACCESS_NETWORK_STATE", "INTERNET", "POST_NOTIFICATIONS", "RECEIVE_BOOT_COMPLETED", "SCHEDULE_EXACT_ALARM", "USE_EXACT_ALARM"]);
  assert.match(xml, /android\.permission\.SCHEDULE_EXACT_ALARM" android:maxSdkVersion="32"/);
  assert.doesNotMatch(xml, /USE_FULL_SCREEN_INTENT|REQUEST_IGNORE_BATTERY_OPTIMIZATIONS|WAKE_LOCK/);
  const receiver = /<receiver android:name="dev\.klaxon\.v2\.alerts\.AlertReceiver" android:exported="false">([\s\S]*?)<\/receiver>/.exec(xml);
  assert.ok(receiver && xml.split("<receiver").length === 2);
  assert.deepEqual(Array.from(receiver[1].matchAll(/android:name="android\.intent\.action\.([A-Z_]+)"/g), match => match[1]),
    ["BOOT_COMPLETED", "MY_PACKAGE_REPLACED", "TIME_SET"]);
  // Inside the application, after its activities.
  assert.ok(xml.indexOf("<receiver") > xml.lastIndexOf("</activity>") && xml.indexOf("</receiver>") < xml.indexOf("</application>"));
});

test("the side-by-side planner has one install ID and a distinct task link and output for each pin", () => {
  for (const slug of ["offline-proof-v2", "next-deployment"]) {
    const origin = `https://${slug}.convex.cloud`;
    const stable = androidOwnerPackage(origin, { sideBySide: true });
    const candidate = androidOwnerPackage(origin);
    assert.equal(stable.origin, origin);
    assert.equal(stable.applicationId, "com.klaxon.planner");
    assert.equal(stable.directory, "side-by-side/for-" + slug);
    assert.equal(stable.taskScheme, "klaxon-planner-" + slug);
    assert.notEqual(stable.applicationId, candidate.applicationId);
    assert.notEqual(stable.directory, candidate.directory);
    const xml = ownerAndroidManifest('<application android:usesCleartextTraffic="true"><activity android:launchMode="singleTask"></activity></application>', stable);
    assert.ok(xml.includes(`android:scheme="klaxon-planner-${slug}"`));
    assert.ok(!xml.includes(candidate.taskScheme));
  }
});

test("side-by-side packaging requires the exact HTTPS deployment origin", () => {
  for (const origin of [undefined, "http://localhost:3210", "https://offline-proof-v2.convex.cloud/",
    "https://offline-proof-v2.convex.cloud:443", "https://offline-proof-v2.convex.cloud?pin=other"]) {
    assert.throws(() => androidOwnerPackage(origin, { sideBySide: true }));
  }
});
