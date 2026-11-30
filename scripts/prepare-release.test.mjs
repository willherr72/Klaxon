import test from 'node:test';
import assert from 'node:assert/strict';
import { selectBuild, requireReleaseRef, requireNewer, releaseNotes, verifyRemoteTags } from './prepare-release.mjs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

test('only a successful main build of the exact source revision can ship', () => {
  const good = { id: 8, head_sha: 'a'.repeat(40), head_branch: 'main', conclusion: 'success', status: 'completed', event: 'push' };
  assert.equal(selectBuild([
    { ...good, id: 11, head_sha: 'b'.repeat(40) },
    { ...good, id: 10, conclusion: 'failure' },
    { ...good, id: 9, head_branch: 'unreviewed' }, good,
  ], 'a'.repeat(40)), 8);
  assert.equal(selectBuild([{ ...good, status: 'in_progress' }], good.head_sha), null);
});

test('only the main branch can run a nonpublishing signing check', () => {
  const tag = 'v0.11.0';
  requireReleaseRef(false, 'branch', 'main', tag);
  for (const [type, name] of [['branch', 'feature'], ['tag', tag], ['tag', 'main']]) {
    assert.throws(() => requireReleaseRef(false, type, name, tag), /main branch/);
  }
});

test('publication requires the matching version tag', () => {
  const tag = 'v0.11.0';
  requireReleaseRef(true, 'tag', tag, tag);
  for (const [type, name] of [['branch', 'main'], ['branch', tag], ['tag', 'v0.10.4'], ['tag', tag + '-planner.1']]) {
    assert.throws(() => requireReleaseRef(true, type, name, tag), /matching version tag/);
  }
});

test('publication rejects same, older and malformed release versions', () => {
  requireNewer('0.10.4', 'v0.10.3');
  requireNewer('0.11.0', 'v0.10.99');
  for (const version of ['0.10.3', '0.9.9', 'dev']) assert.throws(() => requireNewer(version, 'v0.10.3'));
});

test('a newer version name cannot reuse or lower the Android install code', () => {
  assert.throws(() => requireNewer('0.11.0', 'v0.10.1000'), /versionCode/);
  assert.throws(() => requireNewer('0.11.0', 'v0.10.4', {}, { versionCode: 45000 }), /versionCode/);
  assert.throws(() => requireNewer('0.11.0', 'v0.10.4', { versionCode: 45000 }, { 'version-code': 45000 }), /versionCode/);
  requireNewer('0.11.0', 'v0.10.4', { versionCode: 45001 }, { versionCode: 45000 });
  for (const invalid of [{ autoIncrementVersionCode: true }, { 'auto-increment-version-code': true },
    { versionCode: '45000' }, { versionCode: 0 }, { versionCode: 2100000001 }]) {
    assert.throws(() => requireNewer('0.11.0', 'v0.10.4', invalid, {}), /versionCode/);
    assert.throws(() => requireNewer('0.11.0', 'v0.10.4', {}, invalid), /versionCode/);
  }
});

test('final publication checks install codes across all published stable releases even when latest is pinned', async t => {
  const prefix = join(tmpdir(), 'klaxon-android-release-');
  const directory = await mkdtemp(prefix);
  t.after(() => {
    if (!resolve(directory).startsWith(resolve(prefix))) throw Error('Unexpected fixture path');
    return rm(directory, { recursive: true, force: true });
  });
  const scripts = join(directory, 'scripts');
  const rust = join(directory, 'src-tauri');
  await Promise.all([mkdir(scripts), mkdir(rust)]);
  for (const name of ['prepare-release.mjs', 'release-check.mjs', 'windows-payload.mjs', 'verify.mjs']) {
    await copyFile(new URL(name, import.meta.url), join(scripts, name));
  }
  const writeConfig = (version, versionCode) => writeFile(join(rust, 'tauri.conf.json'),
    JSON.stringify({ version, bundle: { android: { versionCode } } }));
  const git = args => execFileSync('git', ['-C', directory, ...args], { stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Release fixture']);
  git(['config', 'user.email', 'release@example.invalid']);
  git(['config', 'commit.gpgSign', 'false']);
  git(['config', 'tag.gpgSign', 'false']);
  git(['remote', 'add', 'origin', directory]);
  await writeConfig('0.10.3', 44000);
  git(['add', 'src-tauri/tauri.conf.json']);
  git(['commit', '-m', 'Older release marked latest']);
  git(['tag', 'v0.10.3']);
  await writeConfig('0.10.4', 45000);
  git(['add', 'src-tauri/tauri.conf.json']);
  git(['commit', '-m', 'Previous Android release used an explicit code']);
  git(['tag', '-a', 'v0.10.4', '-m', 'Previous release']);
  const version = '0.11.0';
  await writeFile(join(directory, 'package.json'), JSON.stringify({ version, klaxonReleaseChannel: 'v1-stable' }));
  await writeFile(join(directory, 'package-lock.json'), JSON.stringify({ version, packages: { '': { version } } }));
  const cargo = 'name = "klaxon"\nversion = "0.11.0"\n';
  await writeFile(join(rust, 'Cargo.toml'), '[package]\n' + cargo);
  await writeFile(join(rust, 'Cargo.lock'), '[[package]]\n' + cargo);
  const api = join(directory, 'local-api.mjs');
  await writeFile(api, `
globalThis.fetch = async url => {
  const path = new URL(url).pathname + new URL(url).search;
  const releases = '/repos/example/fixture/releases';
  const stable = tag_name => ({ tag_name, draft: false, prerelease: false });
  if (path === releases + '/latest') return Response.json(stable('v0.10.3'));
  if (path === releases + '?per_page=100&page=1') return Response.json([
    stable('v0.10.3'), { ...stable('v0.11.0'), draft: true },
    ...Array.from({ length: 98 }, (_, i) => ({ ...stable('v1.0.0-rc.' + i), prerelease: true })),
  ]);
  if (path === releases + '?per_page=100&page=2') return Response.json([stable('v0.10.4')]);
  throw new Error('Unexpected API request: ' + path);
};
`);
  const preflight = () => {
    git(['add', '.']);
    git(['commit', '-m', 'Candidate version']);
    git(['tag', '-f', 'v0.11.0']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    return spawnSync(process.execPath, ['--import', pathToFileURL(api).href, 'scripts/prepare-release.mjs', '--final-check'], {
      cwd: directory, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: 'example/fixture', GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: 'v0.11.0', GITHUB_OUTPUT: join(directory, 'unused'), GH_TOKEN: 'fixture', PUBLISH_RELEASE: 'true' },
    });
  };
  await writeConfig(version, 45000);
  const declined = preflight();
  assert.equal(declined.status, 1, declined.stderr);
  assert.match(declined.stderr, /versionCode 45000 must be strictly greater than v0\.10\.4's 45000/);
  await writeConfig(version, 45001);
  const accepted = preflight();
  assert.equal(accepted.status, 0, accepted.stderr);
  // A matching plain tag must not make the Planner candidate the v1 updater's latest release.
  for (const klaxonReleaseChannel of ['planner-prerelease', undefined]) {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ version, klaxonReleaseChannel }));
    const wrongChannel = preflight();
    assert.equal(wrongChannel.status, 1, 'v1 preflight accepted the wrong or unspecified source channel');
    assert.match(wrongChannel.stderr, /release channel.*v1-stable/i);
  }
});

test('release notes must contain the requested dated changelog section', () => {
  const changelog = '# Changelog\n\n## [0.10.4] - 2026-09-14\n\nFixed sync.\n\n## [0.10.3] - 2026-09-13\nOld.\n';
  assert.equal(releaseNotes(changelog, '0.10.4'), 'Fixed sync.');
  assert.throws(() => releaseNotes(changelog, '0.11.0'));
});

test('remote lightweight and annotated tags must still point at the validated commit', async () => {
  const prefix = join(tmpdir(), 'klaxon-release-tag-');
  const directory = await mkdtemp(prefix);
  const git = args => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(['init']);
    git(['-c', 'user.name=CI test', '-c', 'user.email=ci@example.invalid', 'commit', '--allow-empty', '-m', 'first']);
    const first = git(['rev-parse', 'HEAD']);
    git(['tag', 'v0.10.4']);
    git(['-c', 'user.name=CI test', '-c', 'user.email=ci@example.invalid', 'tag', '-a', 'v0.10.5', '-m', 'annotated']);
    const expected = new Map([['v0.10.4', first], ['v0.10.5', first]]);
    verifyRemoteTags(directory, expected);
    git(['-c', 'user.name=CI test', '-c', 'user.email=ci@example.invalid', 'commit', '--allow-empty', '-m', 'second']);
    git(['tag', '-f', 'v0.10.4']);
    assert.throws(() => verifyRemoteTags(directory, expected), /moved|match/);
    assert.throws(() => verifyRemoteTags(directory, new Map([['v9.9.9', first]])), /missing|match/);
  } finally {
    if (!resolve(directory).startsWith(resolve(prefix))) throw Error('Unexpected fixture path');
    await rm(directory, { recursive: true, force: true });
  }
});
