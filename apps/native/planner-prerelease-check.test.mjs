import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyPlannerPrerelease } from './planner-prerelease-check.mjs';

const version = '2.0.0';
const tag = 'v2.0.0-planner.1';
const manifest = { file: 'release-manifest.json', size: 500, sha256: 'c'.repeat(64) };
const installer = { file: 'Klaxon_2.0.0_x64-setup.exe', size: 1000, sha256: 'a'.repeat(64) };
const apk = { file: 'klaxon-2.0.0-arm64.apk', size: 2000, sha256: 'b'.repeat(64) };

function uploaded(file, id, releaseTag) {
  return { id, name: file.file, state: 'uploaded', size: file.size, digest: `sha256:${file.sha256}`,
    browser_download_url: `https://github.com/fixture/klaxon/releases/download/${releaseTag}/${file.file}` };
}

function evidence(withManifest = false) {
  const verifiedAssets = withManifest ? [installer, apk, manifest] : [installer, apk];
  const v1Tag = 'v0.11.1';
  const latestV1Before = {
    id: 1, tag_name: v1Tag, target_commitish: 'main', draft: false, prerelease: false,
    assets: [uploaded({ file: 'Klaxon_0.11.1_x64-setup.exe', size: 900, sha256: 'd'.repeat(64) }, 10, v1Tag),
      uploaded({ file: 'klaxon-0.11.1-arm64.apk', size: 1900, sha256: 'e'.repeat(64) }, 11, v1Tag), uploaded(manifest, 12, v1Tag)],
  };
  return {
    version, tag, verifiedAssets: structuredClone(verifiedAssets), latestV1Before,
    latestV1After: structuredClone(latestV1Before),
    plannerRelease: { id: 2, tag_name: tag, draft: false, prerelease: true,
      assets: verifiedAssets.map((file, index) => uploaded(file, 20 + index, tag)) },
  };
}

test('checks the published Planner pair and unchanged latest stable release', () => {
  const input = evidence();
  input.latestV1After.assets.reverse();
  verifyPlannerPrerelease(input);

  // Some older releases have no digest. Retain the updater's URL and asset ID in that case.
  input.latestV1Before.assets[0].digest = null;
  delete input.latestV1After.assets.find(asset => asset.id === 10).digest;
  verifyPlannerPrerelease(input);
});

test('the selected Planner tag identifies its artifact version and the latest stable records identify their target', () => {
  for (const tag of ['v2.0.1-planner.1', 'v2.0.0', 'nightly']) {
    const input = evidence();
    input.tag = input.plannerRelease.tag_name = tag;
    assert.throws(() => verifyPlannerPrerelease(input), /tag/i);
  }
  const input = evidence();
  delete input.latestV1Before.target_commitish;
  delete input.latestV1After.target_commitish;
  assert.throws(() => verifyPlannerPrerelease(input), /target/i);
});

test('a side-by-side release check catches files an installed v1 updater could select', () => {
  // v0.10.3 tries its running-version filename before the first suffix match.
  for (const [suffix, extra] of [['x64-setup.exe', installer], ['-arm64.apk', apk]]) {
    const input = evidence();
    for (const stable of [input.latestV1Before, input.latestV1After]) {
      stable.assets.unshift(uploaded(extra, 99, stable.tag_name));
    }
    assert.equal(input.latestV1Before.assets.find(a => a.name.endsWith(suffix)).name, extra.file);
    assert.throws(() => verifyPlannerPrerelease(input), /v1.*updater/i);

    // Even after the intended installer, an older running version can select its exact match.
    for (const stable of [input.latestV1Before, input.latestV1After]) {
      stable.assets.shift();
      stable.assets.push(uploaded({ ...extra, file: extra.file.replace('2.0.0', '0.10.3') }, 99, stable.tag_name));
    }
    assert.throws(() => verifyPlannerPrerelease(input), /v1.*updater/i);
  }
});

test('unchanged v1 asset records cannot offer the Planner installer under a stable filename', () => {
  for (const [index, file] of [installer, apk].entries()) {
    const input = evidence();
    for (const stable of [input.latestV1Before, input.latestV1After]) {
      Object.assign(stable.assets[index], { size: file.size, digest: 'sha256:' + file.sha256 });
    }
    assert.throws(() => verifyPlannerPrerelease(input), /v1.*Planner installer/);
    for (const stable of [input.latestV1Before, input.latestV1After]) stable.assets[index].digest = null;
    assert.throws(() => verifyPlannerPrerelease(input), /missing.*v1.*digest/i);
    const stable = input.latestV1Before.assets[index];
    input.downloadedV1Assets = [{ id: stable.id, file: stable.name, size: stable.size, sha256: file.sha256 }];
    assert.throws(() => verifyPlannerPrerelease(input), /v1.*Planner installer/);
    input.downloadedV1Assets[0].sha256 = 'f'.repeat(64);
    verifyPlannerPrerelease(input);
    input.downloadedV1Assets[0].id++;
    assert.throws(() => verifyPlannerPrerelease(input), /missing.*v1.*digest/i);
  }
});

test('checks the manifest attachment against its own verified file size and digest when used', () => {
  verifyPlannerPrerelease(evidence(true));
  for (const change of [
    input => { input.plannerRelease.assets.pop(); },
    input => { input.verifiedAssets.pop(); },
    input => { input.plannerRelease.assets.at(-1).digest = `sha256:${'0'.repeat(64)}`; },
    input => { input.plannerRelease.assets.at(-1).size += 1; },
  ]) {
    const input = evidence(true);
    change(input);
    assert.throws(() => verifyPlannerPrerelease(input), /asset/i);
  }
});

test('Linux publication evidence requires both versioned packages and the manifest with matching digests', () => {
  const input = evidence(true);
  for (const asset of [
    { file: 'klaxon-planner-2.0.0-1-x86_64.pkg.tar.zst', size: 3000, sha256: '1'.repeat(64) },
    { file: 'Klaxon_Planner_2.0.0_amd64.AppImage', size: 4000, sha256: '2'.repeat(64) },
  ]) {
    input.verifiedAssets.push(asset);
    input.plannerRelease.assets.push(uploaded(asset, 20 + input.verifiedAssets.length, tag));
  }
  verifyPlannerPrerelease(input);
  for (const index of [2, 3, 4]) {
    const missing = structuredClone(input);
    missing.verifiedAssets.splice(index, 1);
    missing.plannerRelease.assets.splice(index, 1);
    assert.throws(() => verifyPlannerPrerelease(missing), /asset/i);
    const changed = structuredClone(input);
    changed.plannerRelease.assets[index].digest = 'sha256:' + '0'.repeat(64);
    assert.throws(() => verifyPlannerPrerelease(changed), /asset/i);
  }
  for (const stable of [input.latestV1Before, input.latestV1After]) {
    stable.assets[0].digest = input.plannerRelease.assets[3].digest;
  }
  assert.throws(() => verifyPlannerPrerelease(input), /v1.*Planner installer/);
});

test('requires the explicitly selected Planner tag on its own published prerelease', () => {
  for (const change of [
    { draft: true }, { prerelease: false }, { tag_name: 'v2.0.0-other' }, { id: 1 },
    { make_latest: 'true' }, { make_latest: 'legacy' },
  ]) {
    const input = evidence();
    Object.assign(input.plannerRelease, change);
    assert.throws(() => verifyPlannerPrerelease(input), /Planner|tag/i);
  }
});

test('rejects an unverified, renamed, missing, duplicated, or incomplete Planner attachment', () => {
  for (const change of [
    input => { input.plannerRelease.assets.pop(); },
    input => { input.plannerRelease.assets[1] = { ...input.plannerRelease.assets[0] }; },
    input => { input.plannerRelease.assets[0].id = input.plannerRelease.assets[1].id; },
    input => { input.plannerRelease.assets[0].name = 'Klaxon Planner_2.0.0_x64-setup.exe'; },
    input => { input.plannerRelease.assets[0].state = 'starter'; },
    input => { input.plannerRelease.assets[0].size += 1; },
    input => { input.plannerRelease.assets[1].digest = null; },
    input => { input.plannerRelease.assets[1].digest = `sha256:${'0'.repeat(64)}`; },
    input => { input.verifiedAssets[0].sha256 = 'unverified'; },
    input => { input.verifiedAssets[0].size = 0; },
    input => {
      input.verifiedAssets[1].file = 'klaxon-0.11.1-arm64.apk';
      input.plannerRelease.assets[1].name = input.verifiedAssets[1].file;
    },
    input => {
      const extra = { ...manifest, file: 'notes.txt' };
      input.verifiedAssets.push(extra);
      input.plannerRelease.assets.push(uploaded(extra, 22, tag));
    },
  ]) {
    const input = evidence();
    change(input);
    assert.throws(() => verifyPlannerPrerelease(input), /asset/i);
  }
});

test('rejects changed or incomplete latest v1 evidence', () => {
  for (const change of [
    input => { input.latestV1After = input.plannerRelease; },
    input => { input.latestV1Before.draft = true; },
    input => { input.latestV1After.prerelease = true; },
    input => { input.latestV1After.id += 1; },
    input => { input.latestV1After.tag_name = 'v0.11.0'; },
    input => { input.latestV1After.target_commitish = 'other-branch'; },
    input => { input.latestV1After.assets[0].id += 100; },
    input => { input.latestV1After.assets[0].name += '.old'; },
    input => { input.latestV1After.assets[0].size += 1; },
    input => { input.latestV1After.assets[0].digest = `sha256:${'0'.repeat(64)}`; },
    input => { input.latestV1After.assets[0].browser_download_url += '.other'; },
    input => { input.latestV1After.assets[0].state = 'starter'; },
    input => { input.latestV1After.assets.pop(); },
    input => { input.latestV1Before.assets.shift(); input.latestV1After.assets.shift(); },
  ]) {
    const input = evidence();
    change(input);
    assert.throws(() => verifyPlannerPrerelease(input), /v1/i);
  }
});

test('CLI checks saved evidence and exits nonzero when the latest release has changed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'klaxon-publication-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'evidence.json');
  const script = fileURLToPath(new URL('./planner-prerelease-check.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, file], { encoding: 'utf8', windowsHide: true });
  const input = evidence(true);
  await writeFile(file, JSON.stringify(input));
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout), { planner: { id: 2, tag, version }, latestV1: { id: 1, tag: 'v0.11.1' } });

  input.latestV1After.id += 2;
  await writeFile(file, JSON.stringify(input));
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /latest v1 release ID/i);
});

test('CLI reconciles an interrupted publication from the saved baseline and two later REST records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'klaxon-readback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ['baseline.json', 'planner.json', 'latest.json'].map(name => join(dir, name));
  const sourceCommit = 'a'.repeat(40);
  const { plannerRelease, latestV1After, ...before } = evidence(true);
  for (const stable of [before.latestV1Before, latestV1After]) {
    stable.assets[0].size = installer.size;
    stable.assets[0].digest = null;
  }
  const v1 = before.latestV1Before.assets[0];
  const baseline = { ...before, sourceCommit, draftId: plannerRelease.id,
    downloadedV1Assets: [{ id: v1.id, file: v1.name, size: v1.size, sha256: 'd'.repeat(64) }] };
  const release = { ...plannerRelease, target_commitish: sourceCommit };
  const script = fileURLToPath(new URL('./planner-prerelease-check.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, ...files], { encoding: 'utf8', windowsHide: true });
  await Promise.all([baseline, release, latestV1After].map((record, i) => writeFile(files[i], JSON.stringify(record))));
  const confirmed = run();
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(confirmed.stdout).planner.id, baseline.draftId);
  for (const change of [{ id: 99 }, { target_commitish: 'b'.repeat(40) }, { draft: true }]) {
    await writeFile(files[1], JSON.stringify({ ...release, ...change }));
    assert.equal(run().status, 1);
  }
  await writeFile(files[1], JSON.stringify(release));
  await writeFile(files[0], JSON.stringify({ ...baseline, downloadedV1Assets: [] }));
  assert.match(run().stderr, /missing.*v1.*digest/i);
  await writeFile(files[0], JSON.stringify(before));
  assert.equal(run().status, 1, 'Recovery requires the identity of the draft and source from before publication');
});
