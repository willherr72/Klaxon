import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { rehearseCandidateCommit } from './rehearse-candidate-commit.mjs';

const origin = 'https://candidate-fixture.convex.cloud';
const windowsScript = 'apps/native/package-windows-planner.mjs';
const androidScript = 'apps/native/package-android-planner.mjs';
const windowsDir = 'apps/native/src-tauri/target/windows-owner-session/for-candidate-fixture';
const androidDir = 'apps/native/src-tauri/target/android-owner-session/for-candidate-fixture';
const windowsFile = windowsDir + '/cargo/release/bundle/nsis/installer.exe';
const androidFile = androidDir + '/planner.apk';

function packager(platform, output, sideBySide = false) {
  const args = platform === 'windows' ? ['--installer'] : ['--target', 'aarch64', '--skip-release-lint'];
  if (sideBySide) args.push('--side-by-side');
  return `import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
assert.equal(process.env.KLAXON_PLANNER_ORIGIN, ${JSON.stringify(origin)});
assert.equal(process.env.CARGO_NET_OFFLINE, 'true');
const output = ${JSON.stringify(output)};
await mkdir(dirname(output), {recursive:true});
await writeFile(output, await readFile('input.txt'));`;
}

async function fixture(t, sideBySide = false) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'klaxon-commit-check-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  const repo = join(root, 'repo');
  const tempParent = join(root, 'scratch');
  const hooks = join(root, 'empty-hooks');
  await Promise.all([mkdir(repo), mkdir(tempParent), mkdir(hooks)]);
  function git(...args) {
    return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + hooks,
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', ...args],
    { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  }
  const put = async (name, content) => {
    await mkdir(dirname(join(repo, name)), { recursive: true });
    await writeFile(join(repo, name), content);
  };
  const commit = () => {
    git('add', '--force', '.');
    git('commit', '--quiet', '-m', 'Synthetic candidate input');
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  for (const app of ['web', 'native']) {
    const pkg = { name: 'fixture-' + app, version: '1.0.0', private: true };
    await put('apps/' + app + '/package.json', JSON.stringify(pkg));
    await put('apps/' + app + '/package-lock.json', JSON.stringify({ name: pkg.name, version: pkg.version,
      lockfileVersion: 3, packages: { '': pkg } }));
  }
  const installer = sideBySide ? windowsFile.replace('windows-owner-session', 'windows-side-by-side') : windowsFile;
  const apk = sideBySide ? androidFile.replace('android-owner-session/', 'android-owner-session/side-by-side/') : androidFile;
  await put(windowsScript, packager('windows', installer, sideBySide));
  await put(androidScript, packager('android', apk, sideBySide));
  await put('input.txt', 'committed');
  const first = commit();
  const inspector = join(root, 'inspect.mjs');
  await writeFile(inspector, `import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
const [rootFlag, dir, originFlag, origin, mode] = process.argv.slice(2);
if (mode !== ${sideBySide ? "'--side-by-side'" : 'undefined'}) throw Error('Wrong distribution');
if (rootFlag !== '--root' || originFlag !== '--origin') throw Error('Unexpected inspector arguments');
async function info(name) {
  const data = await readFile(join(dir, name));
  return { file: basename(name), sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
}
console.log(JSON.stringify({kind:'klaxon-owner-candidate-pair', origin, version:'1.0.0',
  distribution:mode && 'side-by-side',
  windows:{...await info(${JSON.stringify(installer)}), identifier:mode && 'com.klaxon.planner'},
  android:{...await info(${JSON.stringify(apk)}), applicationId:mode && 'com.klaxon.planner'}}));`);
  const run = (sha, retainIn, skipReleaseLint = true) => rehearseCandidateCommit({ repo, tempParent, inspector, origin, commit: sha, skipReleaseLint, retainIn, sideBySide });
  const clean = async () => assert.deepEqual(await readdir(tempParent), []);
  return { root, repo, run, first, put, commit, clean, inspector };
}

test('retains both inspected binaries and their exact-commit report on request', async t => {
  const f = await fixture(t);
  const { retainedDirectory, ...report } = await f.run(f.first, f.root);
  assert.equal(dirname(retainedDirectory), f.root);
  assert.equal(report.sourceCommit, f.first);
  assert.deepEqual(await readdir(retainedDirectory).then(names => names.sort()), ['installer.exe', 'pair.json', 'planner.apk']);
  for (const asset of [report.windows, report.android]) {
    assert.equal(await readFile(join(retainedDirectory, asset.file), 'utf8'), 'committed');
  }
  assert.deepEqual(JSON.parse(await readFile(join(retainedDirectory, 'pair.json'), 'utf8')), report);
  await f.clean();
});

test('a changed APK leaves neither a partial handoff nor a success report', async t => {
  const f = await fixture(t);
  await writeFile(f.inspector, (await readFile(f.inspector, 'utf8')) +
    `\nawait (await import('node:fs/promises')).writeFile(join(dir, ${JSON.stringify(androidFile)}), 'modified!');`);
  const before = await readdir(f.root);
  await assert.rejects(f.run(f.first, f.root), /changed after inspection/i);
  assert.deepEqual(await readdir(f.root), before);
  await f.clean();
});

test('builds and retains the separate rollout identity from both archived packagers', async t => {
  const f = await fixture(t, true);
  const { retainedDirectory, ...report } = await f.run(f.first, f.root);
  assert.equal(report.distribution, 'side-by-side');
  assert.equal(report.windows.identifier, 'com.klaxon.planner');
  assert.equal(report.android.applicationId, 'com.klaxon.planner');
  for (const asset of [report.windows, report.android]) {
    assert.equal(await readFile(join(retainedDirectory, asset.file), 'utf8'), 'committed');
  }
  assert.deepEqual(JSON.parse(await readFile(join(retainedDirectory, 'pair.json'), 'utf8')), report);
  await writeFile(f.inspector, (await readFile(f.inspector, 'utf8')).replace("distribution:mode && 'side-by-side'", 'distribution:undefined'));
  await assert.rejects(f.run(f.first), /invalid candidate pair/i);
  await f.clean();
});

test('a retention destination must be a directory before either build runs', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(f.first, join(f.repo, 'input.txt')), /existing directory/i);
  assert.equal(await readFile(join(f.repo, 'input.txt'), 'utf8'), 'committed');
  await f.clean();
});

test('a full rehearsal retains the checked arm64 lint XML or fails before handing off either package', async t => {
  const f = await fixture(t, true);
  const apk = androidFile.replace('android-owner-session/', 'android-owner-session/side-by-side/');
  const assemble = `import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
const apk = ${JSON.stringify(apk)};
await mkdir(dirname(apk), { recursive: true });
await writeFile(apk, 'committed');
const flag = process.argv.indexOf('--release-lint-report');`;
  await f.put(androidScript, assemble);
  const before = await readdir(f.root);
  await assert.rejects(f.run(f.commit(), f.root, false), /lint/i);
  assert.deepEqual(await readdir(f.root), before);
  await f.clean();

  const xml = '<issues format="6" by="lint fixture"/>';
  const emit = value => assemble + `\nif (flag !== -1) await writeFile(process.argv[flag + 1], ${JSON.stringify(value)});`;
  await f.put(androidScript, emit('<issues format="6" by="lint fixture"><issue id="X" message="fixture" severity="Error"/></issues>'));
  await assert.rejects(f.run(f.commit(), f.root, false));
  assert.deepEqual(await readdir(f.root), before);
  await f.put(androidScript, emit(xml));
  const { retainedDirectory, ...report } = await f.run(f.commit(), f.root, false);
  assert.equal(report.releaseLintSkipped, false);
  assert.deepEqual(report.releaseLint, { task: ':app:lintArm64Release', file: 'android-release-lint.xml',
    size: Buffer.byteLength(xml), sha256: createHash('sha256').update(xml).digest('hex') });
  assert.equal(await readFile(join(retainedDirectory, report.releaseLint.file), 'utf8'), xml);
  assert.deepEqual(JSON.parse(await readFile(join(retainedDirectory, 'pair.json'), 'utf8')), report);
  await f.clean();
});

test('builds both packages from the same committed snapshot and ignores dirty packagers and inputs', async t => {
  const f = await fixture(t);
  await f.put('input.txt', 'another committed input');
  const second = f.commit();
  await f.put(windowsScript, 'throw Error("dirty packager ran")');
  await f.put('input.txt', 'dirty');
  const firstReport = await f.run(f.first);
  const secondReport = await f.run(second);
  assert.equal(firstReport.sourceCommit, f.first);
  assert.equal(secondReport.sourceCommit, second);
  assert.equal(firstReport.windows.size, 'committed'.length);
  assert.equal(secondReport.android.size, 'another committed input'.length);
  assert.equal(firstReport.windows.sha256, firstReport.android.sha256);
  assert.notEqual(firstReport.android.sha256, secondReport.android.sha256);
  assert.equal(firstReport.releaseLintSkipped, true);
  assert.equal(await readFile(join(f.repo, 'input.txt'), 'utf8'), 'dirty');
  await f.clean();
});

test('rejects a symbolic, abbreviated or unavailable SHA and a commit missing a packager', async t => {
  const f = await fixture(t);
  for (const ref of ['HEAD', f.first.slice(0, 10), 'f'.repeat(40)]) {
    await assert.rejects(f.run(ref), /commit/i);
  }
  await rm(join(f.repo, androidScript));
  await assert.rejects(f.run(f.commit()), /package-android-planner\.mjs/);
  await f.clean();
});

test('CLI looks up the named revision in the selected local source repository', async t => {
  const f = await fixture(t);
  await rm(join(f.repo, windowsScript));
  const sha = f.commit();
  const cli = fileURLToPath(new URL('./rehearse-candidate-commit.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [cli, '--repo', f.repo, '--commit', sha, '--origin', origin],
    { stdio: 'pipe', encoding: 'utf8' }), error =>
    error.status === 1 && error.stderr.includes(`Commit ${sha} does not contain ${windowsScript}`));
});

test('rejects archived build outputs or an Android target left behind by the first build', async t => {
  const f = await fixture(t);
  await f.put(windowsScript, packager('windows', windowsFile) +
    `\nawait mkdir(${JSON.stringify(androidDir)}, {recursive:true});`);
  await assert.rejects(f.run(f.commit()), /fresh|exists|pre-existing/i);
  await f.clean();
  await f.put(windowsScript, packager('windows', windowsFile));
  await f.put(androidFile, 'stale archived output');
  await assert.rejects(f.run(f.commit()), /fresh|exists|pre-existing/i);
  await f.clean();
});

test('failed second build produces no report and cleans the isolated checkout', async t => {
  const f = await fixture(t);
  await f.put(androidScript, 'process.exit(37)');
  await assert.rejects(f.run(f.commit()), /android.*37|37.*android/i);
  await f.clean();
});

test('a successful child exit without the second artifact fails inspection and removes the first', async t => {
  const f = await fixture(t);
  await f.put(androidScript, '// No APK was produced.');
  await assert.rejects(f.run(f.commit()), /inspection failed/i);
  await f.clean();
});
