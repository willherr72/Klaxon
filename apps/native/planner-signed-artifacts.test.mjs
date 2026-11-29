import assert from 'node:assert/strict';
import test from 'node:test';
import { plannerReleaseManifest } from './planner-signed-artifacts.mjs';

const version = '2.0.0';
const approved = {
  version, sourceCommit: 'a'.repeat(40), origin: 'https://synthetic-fixture.convex.cloud',
  releaseLint: { task: ':app:lintArm64Release', file: 'android-release-lint.xml', size: 60, sha256: 'f'.repeat(64) },
  android: { applicationId: 'com.klaxon.planner', abi: 'arm64-v8a', versionCode: 2000000,
    minSdkVersion: 26, size: 350, sha256: 'b'.repeat(64) },
  windows: { identifier: 'com.klaxon.planner', productName: 'Klaxon Planner',
    size: 600, sha256: 'c'.repeat(64), packagedExeSha256: 'd'.repeat(64) },
};
const tag = 'v2.0.0-planner.1';
const windows = { file: 'Klaxon_2.0.0_x64-setup.exe', size: 600, sha256: 'c'.repeat(64) };
const signed = { file: 'klaxon-2.0.0-arm64.apk', size: 400, sha256: 'e'.repeat(64) };
const signature = 'Verifies\nVerified using v2 scheme (APK Signature Scheme v2): true\n' +
  'Verified using v3 scheme (APK Signature Scheme v3): true\nNumber of signers: 1\n' +
  'Signer #1 certificate SHA-256 digest: d2464b90aecb56ac935fb44bad67a8388c618f8ef906996a20cde0f57ebc0fe5\n';

test('manifest binds final files and production certificate to the inspected commit, tag and unsigned payload', () => {
  const report = plannerReleaseManifest(approved, tag, windows, signed, signature);
  assert.equal(report.commit, approved.sourceCommit);
  assert.equal(report.origin, approved.origin);
  assert.deepEqual(report.releaseLint, approved.releaseLint);
  assert.equal(report.tag, tag);
  const [installer, apk] = report.assets;
  assert.equal(installer.sha256, approved.windows.sha256);
  assert.equal(installer.packagedExeSha256, approved.windows.packagedExeSha256);
  assert.equal(apk.unsignedSha256, approved.android.sha256);
  assert.equal(apk.sha256, signed.sha256);
  assert.equal(apk.size, signed.size);
  assert.match(apk.certificateSha256, /^d2464b90/);
});

test('refuses mismatched release names, an altered installer, and a foreign or unverified signer', () => {
  const make = (changes = {}) => plannerReleaseManifest(approved, changes.tag ?? tag, changes.windows ?? windows,
    changes.signed ?? signed, changes.signature ?? signature);
  for (const changes of [
    { tag: 'v2.0.1-planner.1' }, { tag: 'v2.0.0' },
    { windows: { ...windows, size: 1000 } }, { windows: { ...windows, sha256: '9'.repeat(64) } },
    { signed: { ...signed, file: 'klaxon-1.0.0-arm64.apk' } },
    { signature: signature.replace('d2464b90', '00000000') },
    { signature: signature.replace('Verifies', 'DOES NOT VERIFY') },
    { signature: signature.replace('signers: 1', 'signers: 2') },
    { signature: signature.replace('): true', '): false') },
    { signature: signature.replace('v3): true', 'v3): false') },
  ]) assert.throws(() => make(changes));
});
