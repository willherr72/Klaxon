import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, lstat, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { androidOwnerPackage } from './package-android-planner.mjs';
import { fingerprint, inspectPair } from './inspect-candidate-pair.mjs';
import { git } from './planner-release-source.mjs';
import { readReleaseLint } from './planner-signing-inputs.mjs';

// A fresh hosted checkout produces both files in one job without signing credentials.
assert.equal(process.platform, 'win32');
const { PLANNER_COMMIT: commit, PLANNER_VERSION: version, KLAXON_PLANNER_RELEASE_ORIGIN: origin } = process.env;
assert.equal(git('rev-parse', 'HEAD'), commit);
assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '');
const root = resolve('.');
const target = join(root, 'apps/native/src-tauri/target');
await assert.rejects(lstat(target), { code: 'ENOENT' });
const profile = androidOwnerPackage(origin, { sideBySide: true });
const gradleHome = join(process.env.RUNNER_TEMP, 'planner-release-gradle');
await mkdir(gradleHome);
const out = join(process.env.RUNNER_TEMP, 'planner-inputs');
await mkdir(out);
const lint = join(out, 'android-release-lint.xml');
const opts = { stdio: 'inherit', env: { ...process.env, KLAXON_PLANNER_ORIGIN: origin, GRADLE_USER_HOME: gradleHome } };
execFileSync(process.execPath, ['apps/native/package-windows-planner.mjs', '--installer', '--side-by-side', '--allow-nsis-download'], opts);
execFileSync(process.execPath, ['apps/native/package-android-planner.mjs', '--target', 'aarch64', '--side-by-side',
  '--allow-gradle-downloads', '--release-lint-report', lint], opts);
git('diff', '--exit-code', 'HEAD', '--');
const pair = await inspectPair(root, origin, { sideBySide: true });
assert.equal(pair.version, version);
for (const [artifact, directory] of [
  [pair.windows, join(target, 'windows-side-by-side', 'for-' + new URL(origin).hostname.split('.')[0], 'cargo/release/bundle/nsis')],
  [pair.android, join(target, 'android-owner-session', profile.directory)],
]) {
  const destination = join(out, artifact.file);
  await copyFile(join(directory, artifact.file), destination);
  const copy = await fingerprint(destination);
  assert.equal(copy.size, artifact.size);
  assert.equal(copy.sha256, artifact.sha256);
}
const releaseLint = await readReleaseLint(lint);
await writeFile(join(out, 'pair.json'), JSON.stringify({ ...pair, sourceCommit: commit, releaseLintSkipped: false, releaseLint }, null, 2) + '\n', { flag: 'wx' });
