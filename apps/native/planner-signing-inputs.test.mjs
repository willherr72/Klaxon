import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after, before } from 'node:test';
import { verifyPlannerSigningInputs } from './planner-signing-inputs.mjs';

const version = '2.0.0';
const versionCode = 47001;
const minSdkVersion = 28;
const origin = 'https://offline-proof-v2.convex.cloud';
const lintFile = 'android-release-lint.xml';
const lintTask = ':app:lintArm64Release';
const lintWarning = '<issue id="UnusedResources" severity="Warning" message="Keep &amp; review" />';
let sourceRoot;
let sourceParent;
let sourceCommit;
let otherCommit;

before(async () => {
  sourceParent = await realpath(tmpdir());
  sourceRoot = await mkdtemp(join(sourceParent, 'klaxon-signing-source-'));
  const hooks = join(sourceRoot, 'empty-hooks');
  const configPath = 'apps/native/src-tauri/tauri.conf.json';
  const config = join(sourceRoot, configPath);
  await Promise.all([mkdir(hooks), mkdir(dirname(config), { recursive: true })]);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=' + hooks, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args],
  { cwd: sourceRoot, encoding: 'utf8', windowsHide: true }).trim();
  const commit = () => {
    git('add', '--force', configPath);
    git('commit', '--quiet', '-m', 'Synthetic Planner configuration');
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--object-format=sha1');
  const selected = { version, bundle: { android: { 'version-code': versionCode, 'min-sdk-version': minSdkVersion } } };
  await writeFile(config, JSON.stringify(selected));
  sourceCommit = commit();
  await writeFile(config, JSON.stringify({ ...selected, version: '2.0.1' }));
  otherCommit = commit();
  await writeFile(config, JSON.stringify({ version, bundle: { android: { versionCode: versionCode + 1, minSdkVersion: minSdkVersion + 1 } } }));
});

after(async () => {
  if (sourceRoot) {
    const actual = await realpath(sourceRoot);
    assert.equal(actual, sourceRoot);
    assert.equal(dirname(actual), sourceParent);
    await rm(actual, { recursive: true, force: true });
  }
});

function lintXml(issues = '') {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<issues format="6" by="lint 8.11.0">' + issues + '</issues>\n';
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'klaxon-signing-inputs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pairFile = join(dir, 'pair.json');
  const apk = 'klaxon-planner-aarch64-unsigned.apk';
  const installer = `Klaxon Planner_${version}_x64-setup.exe`;
  async function syntheticAsset(file, contents) {
    const bytes = Buffer.from(contents);
    await writeFile(join(dir, file), bytes);
    return { file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  const setLint = async contents => ({ task: lintTask, ...await syntheticAsset(lintFile, contents) });
  const pair = {
    kind: 'klaxon-owner-candidate-pair', distribution: 'side-by-side',
    sourceCommit, version, origin, releaseLintSkipped: false,
    releaseLint: await setLint(lintXml(lintWarning)),
    android: { ...await syntheticAsset(apk, 'not an APK'), applicationId: 'com.klaxon.planner',
      versionCode, minSdkVersion, abi: 'arm64-v8a' },
    windows: { ...await syntheticAsset(installer, 'not an installer'), identifier: 'com.klaxon.planner',
      productName: 'Klaxon Planner', packagedExeSha256: 'b'.repeat(64),
      fileVersion: '2.0.0.0', payloadFileVersion: '2.0.0.0' },
  };
  return {
    pair,
    input: { sourceRoot, sourceCommit, version, origin, pairFile, apkFile: join(dir, apk), installerFile: join(dir, installer) },
    setPair: value => writeFile(pairFile, JSON.stringify(value)),
    setLint,
  };
}

test('requires the exact selected commit, version and origin in a side-by-side report', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const changed of [
    { sourceCommit: 'b'.repeat(40) }, { version: '2.0.1' }, { origin: 'https://other.convex.cloud' },
    { kind: 'klaxon-android-owner-candidate' }, { distribution: undefined },
  ]) {
    await setPair({ ...pair, ...changed });
    await assert.rejects(verifyPlannerSigningInputs(input), /report/i);
  }
  await setPair(pair);
  await assert.rejects(verifyPlannerSigningInputs({ ...input, sourceCommit: 'abcdef' }), /commit/i);
});

test('binds Android settings and numeric version to the selected commit despite working-tree changes', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const [field, value] of [['versionCode', versionCode], ['minSdkVersion', minSdkVersion]]) {
    await setPair({ ...pair, android: { ...pair.android, [field]: value + 1 } });
    await assert.rejects(verifyPlannerSigningInputs(input), new RegExp(field + '.*selected source commit', 'i'));
  }
  await setPair({ ...pair, sourceCommit: otherCommit });
  await assert.rejects(verifyPlannerSigningInputs({ ...input, sourceCommit: otherCommit }), /Planner version.*selected source commit/i);
});

test('rejects skipped or missing Android release lint evidence', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const releaseLintSkipped of [true, undefined, 'false']) {
    await setPair({ ...pair, releaseLintSkipped });
    await assert.rejects(verifyPlannerSigningInputs(input), /release lint/i);
  }
  for (const releaseLint of [undefined, { ...pair.releaseLint, task: ':app:lintDebug' },
    { ...pair.releaseLint, file: '../android-release-lint.xml' }]) {
    await setPair({ ...pair, releaseLint });
    await assert.rejects(verifyPlannerSigningInputs(input), /release lint/i);
  }
  await setPair(pair);
  await rm(join(dirname(input.pairFile), lintFile));
  await assert.rejects(verifyPlannerSigningInputs(input), /release lint XML.*missing/i);
});

test('requires the retained lint XML bytes to match the pair report', async t => {
  const { pair, input, setPair, setLint } = await fixture(t);
  await setPair(pair);
  const changed = await setLint(lintXml(lintWarning.replace('Keep', 'Read')));
  assert.equal(changed.size, pair.releaseLint.size);
  await assert.rejects(verifyPlannerSigningInputs(input), /release lint XML does not match/i);
  await setLint(lintXml());
  await assert.rejects(verifyPlannerSigningInputs(input), /release lint XML does not match/i);
});

test('accepts a complete lint report with warnings and hints and proceeds to the APK check', async t => {
  const { pair, input, setPair, setLint } = await fixture(t);
  const hint = '<issue id="TrimLambda" severity="Hint" message="The lambda argument is unnecessary" />';
  await setPair({ ...pair, releaseLint: await setLint(lintXml(lintWarning + hint)) });
  await assert.rejects(verifyPlannerSigningInputs(input), /Unsigned APK check failed: File is not a zip file/);
});

test('rejects malformed, incomplete and failing lint XML even with matching fingerprints', async t => {
  const { pair, input, setPair, setLint } = await fixture(t);
  for (const [contents, expected] of [
    ['<issues format="6" by="lint 8.11.0">', /malformed lint XML/i],
    ['<!DOCTYPE issues [<!ENTITY info "synthetic">]><issues format="6" by="lint 8.11.0"/>', /malformed lint XML/i],
    ['<issues/>', /incomplete lint report/i],
    [lintXml('<issue id="UnusedResources" message="Undeclared severity" />'), /incomplete lint issue/i],
    [lintXml('<issue id="UnusedResources" severity="Warning" />'), /incomplete lint issue/i],
    [lintXml('<issue id="Synthetic" severity="Unknown" message="Unexpected severity" />'), /incomplete lint issue/i],
    [lintXml('<issue id="Synthetic" severity="Fatal" message="Synthetic failure" />'), /lint report contains Fatal or Error/i],
    [lintXml('<issue id="Synthetic" severity="Error" message="Synthetic failure" />'), /lint report contains Fatal or Error/i],
  ]) {
    await setPair({ ...pair, releaseLint: await setLint(contents) });
    await assert.rejects(verifyPlannerSigningInputs(input), expected);
  }
});

test('requires both recorded Windows FileVersions to match the selected version in all four parts', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const field of ['fileVersion', 'payloadFileVersion']) {
    for (const wrongVersion of [undefined, '2.0.0', '2.0.1.0', '2.0.0.1']) {
      await setPair({ ...pair, windows: { ...pair.windows, [field]: wrongVersion } });
      await assert.rejects(verifyPlannerSigningInputs(input), /FileVersion .*must equal 2\.0\.0\.0/);
    }
  }
});

test('rejects v1, development, stale or malformed artifact identities before invoking inspection tools', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const [platform, changed] of [
    ['android', { applicationId: 'com.klaxon.app' }], ['android', { abi: 'x86_64' }],
    ['android', { minSdkVersion: 24 }], ['android', { versionCode: 0 }],
    ['android', { file: 'klaxon-2.0.0-arm64.apk' }],
    ['windows', { identifier: 'dev.klaxon.v2.candidate.offline-proof-v2' }],
    ['windows', { productName: 'Klaxon' }], ['windows', { packagedExeSha256: 'bad' }],
    ['windows', { size: 0 }], ['windows', { file: 'Klaxon Planner_2.0.1_x64-setup.exe' }],
  ]) {
    await setPair({ ...pair, [platform]: { ...pair[platform], ...changed } });
    await assert.rejects(verifyPlannerSigningInputs(input), /report/i);
  }
});

test('binds each input file to its report name, size and digest before inspection', async t => {
  const { pair, input, setPair } = await fixture(t);
  for (const [platform, changed] of [
    ['windows', { size: pair.windows.size + 1 }], ['windows', { sha256: '0'.repeat(64) }],
    ['android', { size: pair.android.size - 1 }], ['android', { sha256: '0'.repeat(64) }],
  ]) {
    await setPair({ ...pair, [platform]: { ...pair[platform], ...changed } });
    await assert.rejects(verifyPlannerSigningInputs(input), /does not match.*report/i);
  }
  await setPair(pair);
  const renamedApk = join(dirname(input.apkFile), 'other.apk');
  await writeFile(renamedApk, 'not an APK');
  await assert.rejects(verifyPlannerSigningInputs({ ...input, apkFile: renamedApk }), /does not match.*report/i);
});
