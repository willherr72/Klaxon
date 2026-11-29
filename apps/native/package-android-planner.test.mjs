import assert from "node:assert/strict";
import test from "node:test";
import { androidOwnerPackage, ownerAndroidManifest } from "./package-android-planner.mjs";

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
