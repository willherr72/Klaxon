import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { requireDeploymentOrigin } from '../web/build-config.mjs';
import { fingerprint } from './inspect-candidate-pair.mjs';
import { readReleaseLint } from './planner-signing-inputs.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pairInspector = fileURLToPath(new URL('./inspect-candidate-pair.mjs', import.meta.url));
const windowsScript = 'apps/native/package-windows-planner.mjs';
const androidScript = 'apps/native/package-android-planner.mjs';

function buildEnvironment(origin) {
  // Keep the toolchain and its caches available without passing account credentials
  // or selecting a deployment from the caller's environment.
  const names = ['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'ProgramFiles', 'ProgramFiles(x86)',
    'ProgramData', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'USERNAME', 'HOME', 'TEMP', 'TMP', 'TMPDIR',
    'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'GRADLE_USER_HOME',
    'npm_config_cache'];
  return {
    ...Object.fromEntries(names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
    KLAXON_PLANNER_ORIGIN: origin, CARGO_NET_OFFLINE: 'true', RUSTUP_AUTO_INSTALL: '0', npm_config_offline: 'true',
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1',
  };
}

function run(command, args, cwd, env, label, capture = false) {
  const result = spawnSync(command, args, {
    cwd, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 2, 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed (${result.status ?? result.signal})`);
  return capture ? result.stdout.trim() : undefined;
}

async function requireAbsent(path) {
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Fresh build required; pre-existing output or dependencies at ' + path);
}

async function retainPair(target, report, parent, lintFile) {
  const flavor = 'for-' + new URL(report.origin).hostname.split('.')[0];
  const sideBySide = report.distribution === 'side-by-side';
  const outputs = [
    [report.windows, join(target, sideBySide ? 'windows-side-by-side' : 'windows-owner-session', flavor, 'cargo/release/bundle/nsis'), '.exe'],
    [report.android, join(target, 'android-owner-session', sideBySide ? 'side-by-side' : '', flavor), '.apk'],
  ];
  const folder = await mkdtemp(join(parent, 'klaxon-candidates-'));
  try {
    for (const [asset, directory, extension] of outputs) {
      if (!asset.file.endsWith(extension) || /[\\/:]/.test(asset.file)) throw Error('Invalid candidate filename');
      const destination = join(folder, asset.file);
      await copyFile(join(directory, asset.file), destination);
      const copy = await fingerprint(destination);
      if (copy.size !== asset.size || copy.sha256 !== asset.sha256) throw Error('Candidate changed after inspection: ' + asset.file);
    }
    if (report.releaseLint) {
      const copy = join(folder, report.releaseLint.file);
      await copyFile(lintFile, copy);
      await readReleaseLint(copy, report.releaseLint);
    }
    await writeFile(join(folder, 'pair.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    return folder;
  } catch (error) {
    if (await realpath(folder) !== folder || dirname(folder) !== parent) throw Error('Unexpected candidate handoff path');
    await rm(folder, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    throw error;
  }
}

export async function rehearseCandidateCommit({
  repo = root, commit, origin, skipReleaseLint = false, sideBySide = false, tempParent = tmpdir(), inspector = pairInspector, retainIn,
}) {
  if (!/^[a-f0-9]{40}$/.test(commit ?? '')) throw new Error('A full lowercase local commit SHA is required');
  requireDeploymentOrigin(origin, 'origin');
  const retentionParent = retainIn === undefined ? undefined : await realpath(retainIn);
  if (retentionParent && !(await lstat(retentionParent)).isDirectory()) throw Error('--retain-in requires an existing directory');
  const env = buildEnvironment(origin);
  if (run('git', ['cat-file', '-t', commit], repo, env, 'Local commit lookup', true) !== 'commit') {
    throw new Error('The selected object must be a commit');
  }
  for (const script of [windowsScript, androidScript]) {
    if (run('git', ['ls-tree', commit, '--', script], repo, env, 'Commit tree lookup', true) === '') {
      throw new Error(`Commit ${commit} does not contain ${script}`);
    }
  }
  const parent = await realpath(tempParent);
  const scratch = await mkdtemp(join(parent, 'klaxon-commit-pair-'));
  try {
    const checkout = join(scratch, 'source');
    const archive = join(scratch, 'source.tar');
    await mkdir(checkout);
    run('git', ['archive', '--format=tar', '--output', archive, commit], repo, env, 'Commit archive');
    run('tar', ['-xf', archive, '-C', checkout], scratch, env, 'Archive extraction');

    const target = join(checkout, 'apps/native/src-tauri/target');
    await requireAbsent(target);
    const npm = process.platform === 'win32' ? process.execPath : 'npm';
    const npmArgs = process.platform === 'win32' ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : [];
    for (const app of ['apps/web', 'apps/native']) {
      const dir = join(checkout, app);
      await requireAbsent(join(dir, 'node_modules'));
      run(npm, [...npmArgs, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], dir, env, app + ' locked dependencies');
    }
    const modeArgs = sideBySide ? ['--side-by-side'] : [];
    await requireAbsent(join(target, sideBySide ? 'windows-side-by-side' : 'windows-owner-session'));
    run(process.execPath, [windowsScript, '--installer', ...modeArgs], checkout, env, 'Windows candidate build');
    await requireAbsent(join(target, 'android-owner-session'));
    const androidArgs = [androidScript, '--target', 'aarch64'];
    const lintFile = join(scratch, 'android-release-lint.xml');
    if (skipReleaseLint) androidArgs.push('--skip-release-lint');
    else {
      await requireAbsent(lintFile);
      androidArgs.push('--release-lint-report', lintFile);
    }
    run(process.execPath, [...androidArgs, ...modeArgs], checkout, env, 'Android candidate build');
    const pair = JSON.parse(run(process.execPath, [inspector, '--root', checkout, '--origin', origin, ...modeArgs], checkout, env,
      'Candidate pair inspection', true));
    const verifiedAssets = [pair.windows, pair.android].every(asset =>
      typeof asset?.file === 'string' && asset.file.length > 0 && Number.isSafeInteger(asset.size) &&
      asset.size > 0 && /^[0-9a-f]{64}$/.test(asset.sha256));
    const verifiedDistribution = sideBySide
      ? pair.distribution === 'side-by-side' && pair.windows?.identifier === 'com.klaxon.planner' && pair.android?.applicationId === 'com.klaxon.planner'
      : pair.distribution === undefined;
    if (pair.kind !== 'klaxon-owner-candidate-pair' || pair.origin !== origin || !verifiedDistribution ||
        typeof pair.version !== 'string' || !pair.version || !verifiedAssets) {
      throw new Error('Invalid candidate pair inspection');
    }
    const report = { ...pair, sourceCommit: commit, releaseLintSkipped: skipReleaseLint };
    if (!skipReleaseLint) report.releaseLint = await readReleaseLint(lintFile);
    if (!retentionParent) return report;
    const retainedDirectory = await retainPair(target, report, retentionParent, lintFile);
    return { ...report, retainedDirectory };
  } finally {
    const actual = await realpath(scratch);
    if (actual !== scratch || dirname(actual) !== parent || !/^klaxon-commit-pair-[A-Za-z0-9]+$/.test(basename(actual))) {
      throw new Error('Unexpected candidate scratch path');
    }
    await rm(actual, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    repo: { type: 'string' }, commit: { type: 'string' }, origin: { type: 'string' }, 'skip-release-lint': { type: 'boolean' },
    'retain-in': { type: 'string' }, 'side-by-side': { type: 'boolean' },
  } });
  try {
    const report = await rehearseCandidateCommit({
      repo: values.repo, commit: values.commit, origin: values.origin, skipReleaseLint: values['skip-release-lint'],
      sideBySide: values['side-by-side'], retainIn: values['retain-in'],
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
