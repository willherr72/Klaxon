import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAndroidReleaseFlags, validateAndroidMetadata, validateWindowsVersion, createManifest, verifyUploadedDraft, verifyUnsignedBuildReport } from './release-check.mjs';
import { verifyWindowsPayload, verifyWindowsFileVersions } from './windows-payload.mjs';

const cert = 'd2464b90aecb56ac935fb44bad67a8388c618f8ef906996a20cde0f57ebc0fe5';
const badging = "package: name='com.klaxon.app' versionCode='10003' versionName='0.10.3' platformBuildVersionName='15'\n native-code: 'arm64-v8a'\n";
const signature = `Verifies\nVerified using v1 scheme (JAR signing): false\nVerified using v2 scheme (APK Signature Scheme v2): true\nNumber of signers: 1\nSigner #1 certificate SHA-256 digest: ${cert}\n`;

test('APK metadata accepts the production arm64 package and signing identity', () => {
  assert.deepEqual(validateAndroidMetadata(badging, signature, '0.10.3', 10003), {
    package: 'com.klaxon.app', versionName: '0.10.3', versionCode: 10003,
    abis: ['arm64-v8a'], signatureVerified: true, certificateSha256: cert,
  });
});

for (const [name, bad, sig] of [
  ['package', badging.replace('com.klaxon.app', 'com.attacker.app'), signature],
  ['versionName', badging.replace("versionName='0.10.3'", "versionName='0.10.2'"), signature],
  ['versionCode', badging.replace('10003', '10002'), signature],
  ['extra ABI', badging.replace("'arm64-v8a'", "'arm64-v8a' 'x86_64'"), signature],
  ['missing ABI', badging.replace(" native-code: 'arm64-v8a'", ''), signature],
  ['wrong certificate', badging, signature.replace(cert, '0'.repeat(64))],
  ['unsigned', badging, 'DOES NOT VERIFY'],
  ['multiple signers', badging, signature.replace('Number of signers: 1', 'Number of signers: 2')],
]) test(`rejects APK ${name}`, () => assert.throws(() => validateAndroidMetadata(bad, sig, '0.10.3', 10003)));

test('unsigned build inspection is explicitly marked unverified', () => {
  const metadata = validateAndroidMetadata(badging, null, '0.10.3', 10003, true);
  assert.equal(metadata.signatureVerified, false);
  assert.equal(metadata.certificateSha256, null);
});

test('compiled APK manifest permits only absent or explicitly false release flags', () => {
  const app = '    E: application (line=4)\n';
  const tree = '  E: manifest (line=1)\n' + app;
  checkAndroidReleaseFlags(tree);
  assert.throws(() => checkAndroidReleaseFlags(''), /one application/);
  assert.throws(() => checkAndroidReleaseFlags(tree + app), /one application/);
  for (const [name, id] of [['debuggable', '0x0101000f'], ['testOnly', '0x01010272']]) {
    const attribute = '      A: alternate:' + name + '(' + id + ')=';
    checkAndroidReleaseFlags((tree + attribute + '(type 0x12)0x0\n').replaceAll('\n', '\r\n'));
    for (const value of ['(type 0x12)0xffffffff', '@0x7f030001']) {
      assert.throws(() => checkAndroidReleaseFlags(tree + attribute + value + '\n'), new RegExp('android:' + name));
    }
  }
});

test('pre-sign inspection binds the production APK metadata and bytes to its original unsigned build report', async t => {
  const root = await mkdtemp(join(tmpdir(), 'klaxon-unsigned-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'klaxon-0.10.3-arm64.apk');
  await writeFile(file, 'abc');
  const options = { file, badging, version: '0.10.3', versionCode: 10003, commit: 'b'.repeat(40) };
  const report = { schemaVersion: 1, platform: 'android', version: '0.10.3', commit: options.commit,
    file: 'klaxon-0.10.3-arm64.apk', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    package: 'com.klaxon.app', versionName: '0.10.3', versionCode: 10003,
    abis: ['arm64-v8a'], signatureVerified: false, certificateSha256: null };
  await verifyUnsignedBuildReport(options, report);
  for (const change of [{ schemaVersion: 2 }, { platform: 'windows' }, { commit: 'c'.repeat(40) },
    { version: '0.11.0' }, { size: 4 }, { file: 'other.apk' }, { sha256: 'd'.repeat(64) },
    { package: 'dev.klaxon.v2.ownercandidate.test' }, { versionName: '0.1.0' },
    { versionCode: 999 }, { abis: ['x86_64'] }, { signatureVerified: true }, { certificateSha256: cert }]) {
    await assert.rejects(verifyUnsignedBuildReport(options, { ...report, ...change }), /report/);
  }
  for (const [from, to, error] of [
    ['com.klaxon.app', 'dev.klaxon.v2.ownercandidate.test', /package/],
    ['0.10.3', '0.1.0', /versionName/], ['10003', '999', /versionCode/],
    ['arm64-v8a', 'x86_64', /arm64-v8a/],
  ]) {
    await assert.rejects(verifyUnsignedBuildReport({ ...options, badging: badging.replace(from, to) }, report), error);
  }
  await writeFile(file, 'abd');
  await assert.rejects(verifyUnsignedBuildReport(options, report), /report/);
});

test('Windows file version matches all components including revision', () => {
  assert.equal(validateWindowsVersion('0.10.3.0', '0.10.3'), '0.10.3.0');
  assert.throws(() => validateWindowsVersion('0.10.2.0', '0.10.3'));
  assert.throws(() => validateWindowsVersion('0.10.3.1', '0.10.3'));
  assert.throws(() => validateWindowsVersion('', '0.10.3'));
});

test('uses the numeric FILEVERSION emitted by 7-Zip, including its fourth component', () => {
  const strings = 'PRODUCTVERSION 2,0,0,0\r\n{\r\n  VALUE "FileVersion", "2.0.0.0"\r\n}\r\n';
  const resource = fixed => Buffer.from(fixed + strings, 'utf16le');
  const correct = resource('FILEVERSION    2,0,0,0\r\n');
  const wrong = resource('FILEVERSION    2,0,0,1\n');
  assert.deepEqual(verifyWindowsFileVersions(correct, correct, '2.0.0'),
    { fileVersion: '2.0.0.0', payloadFileVersion: '2.0.0.0' });
  assert.throws(() => verifyWindowsFileVersions(wrong, correct, '2.0.0'), /installer FileVersion 2\.0\.0\.1/i);
  assert.throws(() => verifyWindowsFileVersions(correct, wrong, '2.0.0'), /payload FileVersion 2\.0\.0\.1/i);
  for (const missing of ['', 'FILEVERSION    2,0,0\n']) {
    assert.throws(() => verifyWindowsFileVersions(correct, resource(missing), '2.0.0'), /numeric PE FileVersion/);
  }
});

test('Windows payload validation accepts the compiled x64 planner and its NSIS bundle stamp', () => {
  const header = Buffer.alloc(512);
  header.write('MZ');
  header.writeUInt32LE(128, 60);
  header.writeUInt32LE(0x4550, 128);
  header.writeUInt16LE(0x8664, 132);
  header.writeUInt16LE(0x0022, 150);
  header.writeUInt16LE(0x20b, 152);
  const compiled = Buffer.concat([header, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK'), Buffer.from('planner')]);
  const packaged = Buffer.concat([header, Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS'), Buffer.from('planner')]);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(verifyWindowsPayload(compiled, packaged), digest(packaged));
  assert.equal(verifyWindowsPayload(compiled, compiled), digest(compiled));
  const wrongBuild = Buffer.from(packaged);
  wrongBuild[wrongBuild.length - 1] ^= 1;
  assert.throws(() => verifyWindowsPayload(compiled, wrongBuild), /compiled planner/);
  for (const [offset, value] of [[132, 0x14c], [132, 0xaa64], [150, 0x2022], [152, 0x10b], [0, 0]]) {
    const invalid = Buffer.from(compiled);
    invalid.writeUInt16LE(value, offset);
    assert.throws(() => verifyWindowsPayload(invalid, invalid), /x64 PE32/);
  }
  assert.throws(() => verifyWindowsPayload(Buffer.alloc(8), Buffer.alloc(8)), /x64 PE32/);
});

test('draft publication requires exactly the verified stable release assets in uploaded state', () => {
  const source = { version: '0.10.3', tag: 'v0.10.3', commit: 'a'.repeat(40) };
  const windows = { file: 'Klaxon_0.10.3_x64-setup.exe', size: 3, sha256: 'b'.repeat(64) };
  const android = { file: 'klaxon-0.10.3-arm64.apk', size: 4, sha256: 'c'.repeat(64) };
  const manifest = { schemaVersion: 1, ...source, assets: [windows, android] };
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n');
  const uploaded = file => ({ name: file.file, size: file.size, state: 'uploaded', digest: `sha256:${file.sha256}` });
  const uploadedManifest = content => ({
    name: 'release-manifest.json', size: content.length, state: 'uploaded',
    digest: 'sha256:' + createHash('sha256').update(content).digest('hex'),
  });
  const manifestAsset = uploadedManifest(bytes);
  const assets = [manifestAsset, uploaded(android), uploaded(windows)];
  const draft = { draft: true, prerelease: false, tag_name: source.tag, assets };
  verifyUploadedDraft(bytes, draft, source);
  for (const [reason, change] of [
    ['extra Windows installer', { assets: [{ ...uploaded(windows), name: 'Klaxon_0.10.2_x64-setup.exe' }, ...assets] }],
    ['extra Android APK', { assets: [{ ...uploaded(android), name: 'klaxon-0.10.2-arm64.apk' }, ...assets] }],
    ['unexpected attachment', { assets: [...assets, { ...manifestAsset, name: 'notes.txt' }] }],
    ['missing manifest', { assets: assets.slice(1) }],
    ['duplicate replacing APK', { assets: [manifestAsset, uploaded(windows), uploaded(windows)] }],
    ['manifest digest mismatch', { assets: [{ ...manifestAsset, digest: 'sha256:' + '0'.repeat(64) }, ...assets.slice(1)] }],
    ['manifest size mismatch', { assets: [{ ...manifestAsset, size: manifestAsset.size + 1 }, ...assets.slice(1)] }],
    ['installer digest mismatch', { assets: [manifestAsset, uploaded(android), { ...uploaded(windows), digest: null }] }],
    ['APK size mismatch', { assets: [manifestAsset, { ...uploaded(android), size: 5 }, uploaded(windows)] }],
    ['unfinished upload', { assets: [{ ...manifestAsset, state: 'starter' }, ...assets.slice(1)] }],
    ['wrong tag', { tag_name: 'v0.10.2' }],
    ['already published', { draft: false }],
    ['prerelease', { prerelease: true }],
  ]) {
    assert.throws(() => verifyUploadedDraft(bytes, { ...draft, ...change }, source), Error, reason);
  }
  // Same parsed JSON and length, different bytes.
  const padded = Buffer.from(JSON.stringify(manifest) + ' ');
  assert.throws(() => verifyUploadedDraft(padded, draft, source));
  assert.throws(() => verifyUploadedDraft(bytes, draft, { ...source, commit: 'd'.repeat(40) }));

  // A matching remote hash cannot authorize a noncanonical filename in the local manifest.
  const staleWindows = { ...windows, file: 'Klaxon_0.10.2_x64-setup.exe' };
  const staleBytes = Buffer.from(JSON.stringify({ ...manifest, assets: [staleWindows, android] }));
  assert.throws(() => verifyUploadedDraft(staleBytes, {
    ...draft, assets: [uploadedManifest(staleBytes), uploaded(staleWindows), uploaded(android)],
  }, source));
});

test('manifest binds files to validated metadata, hashes, version, and commit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'klaxon-artifacts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commit = 'a'.repeat(40);
  const windowsFile = join(root, 'Klaxon_0.10.3_x64-setup.exe');
  const androidFile = join(root, 'klaxon-0.10.3-arm64.apk');
  await writeFile(windowsFile, 'abc');
  await writeFile(androidFile, 'abc');
  const common = { schemaVersion: 1, version: '0.10.3', commit, size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
  const windowsReport = join(root, 'windows.json');
  const androidReport = join(root, 'android.json');
  const windows = { ...common, platform: 'windows', file: 'Klaxon_0.10.3_x64-setup.exe', fileVersion: '0.10.3.0',
    payload: { file: 'klaxon.exe', architecture: 'x64', fileVersion: '0.10.3.0', sha256: 'c'.repeat(64) } };
  await writeFile(windowsReport, JSON.stringify(windows));
  const android = { ...common, platform: 'android', file: 'klaxon-0.10.3-arm64.apk', package: 'com.klaxon.app', versionName: '0.10.3', versionCode: 10003, abis: ['arm64-v8a'], signatureVerified: true, certificateSha256: cert };
  await writeFile(androidReport, JSON.stringify(android));
  const options = { windowsFile, windowsReport, androidFile, androidReport, version: '0.10.3', versionCode: 10003, tag: 'v0.10.3', commit };
  const result = await createManifest(options);
  assert.equal(result.assets.length, 2);
  assert.equal(result.tag, 'v0.10.3');
  await assert.rejects(createManifest({ ...options, commit: 'b'.repeat(40) }), /commit/i);
  for (const payload of [undefined, { ...windows.payload, file: 'other.exe' },
    { ...windows.payload, architecture: 'ia32' }, { ...windows.payload, fileVersion: '0.10.2.0' },
    { ...windows.payload, sha256: '' }]) {
    await writeFile(windowsReport, JSON.stringify({ ...windows, payload }));
    await assert.rejects(createManifest(options), /payload/i);
  }
  await writeFile(windowsReport, JSON.stringify(windows));
  for (const mutation of [{ signatureVerified: false }, { certificateSha256: '0'.repeat(64) }, { versionCode: 10002 }, { abis: ['arm64-v8a', 'x86_64'] }, { file: 'wrong.apk' }]) {
    await writeFile(androidReport, JSON.stringify({ ...android, ...mutation }));
    await assert.rejects(createManifest(options));
  }
  await writeFile(androidReport, JSON.stringify(android));
  await writeFile(windowsFile, 'abd');
  await assert.rejects(createManifest(options), /hash/i);
  assert.equal((await readFile(androidFile)).toString(), 'abc');
});
