import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fingerprint } from './inspect-candidate-pair.mjs';
import { plannerReleaseManifest, stagePlannerLinuxPackages } from './planner-signed-artifacts.mjs';
import { verifyPlannerLinuxInputs } from './planner-signing-inputs.mjs';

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
const arch = 'klaxon-planner-2.0.0-1-x86_64.pkg.tar.zst';
const appImage = 'Klaxon_Planner_2.0.0_amd64.AppImage';
const signature = 'Verifies\nVerified using v2 scheme (APK Signature Scheme v2): true\n' +
  'Verified using v3 scheme (APK Signature Scheme v3): true\nNumber of signers: 1\n' +
  'Signer #1 certificate SHA-256 digest: d2464b90aecb56ac935fb44bad67a8388c618f8ef906996a20cde0f57ebc0fe5\n';

async function linuxFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'klaxon-planner-linux-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, 'input');
  const output = join(root, 'output');
  await mkdir(input);
  await mkdir(output);
  const assets = [];
  for (const file of [arch, appImage]) {
    await writeFile(join(input, file), 'opaque ' + file);
    assets.push(await fingerprint(join(input, file)));
  }
  const receipt = { sourceCommit: approved.sourceCommit, version, origin: approved.origin, assets };
  const save = changes => writeFile(join(input, 'linux.json'), JSON.stringify({ ...receipt, ...changes }));
  await save();
  return { input, output, assets, save };
}

test('stages only the Linux packages and binds all four files and the production certificate to the inspected source', async t => {
  const { input, output, assets, save } = await linuxFixture(t);
  await save({ assets: assets.toReversed() });
  const linux = await stagePlannerLinuxPackages(input, output, approved);
  assert.deepEqual(linux, assets);
  assert.deepEqual((await readdir(output)).sort(), [arch, appImage].sort());
  for (const asset of assets) assert.deepEqual(await fingerprint(join(output, asset.file)), asset);
  const report = plannerReleaseManifest(approved, tag, windows, signed, signature, linux);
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
  assert.deepEqual(report.assets.slice(2), [
    { ...assets[0], platform: 'linux-arch', identifier: 'com.klaxon.planner', arch: 'x86_64' },
    { ...assets[1], platform: 'linux-appimage', identifier: 'com.klaxon.planner', arch: 'x86_64' },
  ]);
});

test('Linux receipt must match the selected source, exact package names, sizes and SHA-256 digests', async t => {
  const { input, assets: [pkg, image], save } = await linuxFixture(t);
  for (const changes of [
    { sourceCommit: 'b'.repeat(40) }, { version: '2.0.1' }, { origin: 'https://other.convex.cloud' },
    { assets: [pkg] }, { assets: [pkg, pkg] }, { assets: [pkg, image, image] },
    { assets: [pkg, { ...image, file: '../' + appImage }] },
    { assets: [{ ...pkg, size: pkg.size + 1 }, image] }, { assets: [pkg, { ...image, sha256: '0'.repeat(64) }] },
  ]) {
    await save(changes);
    await assert.rejects(verifyPlannerLinuxInputs(input, approved), /Linux/);
  }
  await save();
  for (const asset of [pkg, image]) {
    await writeFile(join(input, asset.file), Buffer.alloc(asset.size));
    await assert.rejects(verifyPlannerLinuxInputs(input, approved), /does not match its receipt/);
    await writeFile(join(input, asset.file), 'opaque ' + asset.file);
  }
});

test('Linux handoff rejects extra or missing files, directories and symlinks', async t => {
  const { input } = await linuxFixture(t);
  const extra = join(input, 'extra');
  await writeFile(extra, '');
  await assert.rejects(verifyPlannerLinuxInputs(input, approved), /exactly/);
  await rm(extra);
  const receipt = join(input, 'linux.json');
  await rm(receipt);
  await assert.rejects(verifyPlannerLinuxInputs(input, approved), /exactly/);
  await mkdir(receipt);
  await assert.rejects(verifyPlannerLinuxInputs(input, approved), /regular files/);
  if (process.platform !== 'win32') {
    await rm(receipt, { recursive: true });
    await symlink(arch, receipt);
    await assert.rejects(verifyPlannerLinuxInputs(input, approved), /regular files/);
  }
});

test('refuses mismatched release names, an altered installer, and a foreign or unverified signer', async t => {
  const { assets } = await linuxFixture(t);
  const make = (changes = {}) => plannerReleaseManifest(approved, changes.tag ?? tag, changes.windows ?? windows,
    changes.signed ?? signed, changes.signature ?? signature, changes.linux ?? assets);
  for (const changes of [
    { tag: 'v2.0.1-planner.1' }, { tag: 'v2.0.0' },
    { windows: { ...windows, size: 1000 } }, { windows: { ...windows, sha256: '9'.repeat(64) } },
    { signed: { ...signed, file: 'klaxon-1.0.0-arm64.apk' } },
    { linux: [] }, { linux: [assets[0], assets[0]] },
    { signature: signature.replace('d2464b90', '00000000') },
    { signature: signature.replace('Verifies', 'DOES NOT VERIFY') },
    { signature: signature.replace('signers: 1', 'signers: 2') },
    { signature: signature.replace('): true', '): false') },
    { signature: signature.replace('v3): true', 'v3): false') },
  ]) assert.throws(() => make(changes));
});
