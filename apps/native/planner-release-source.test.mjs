import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fingerprint } from './inspect-candidate-pair.mjs';
import { publishPlanner } from './planner-release-source-publish.mjs';
import { plannerDispatch, checkPlannerHistory, verifyPlannerDraft } from './planner-release-source.mjs';

const commit = 'a'.repeat(40);
const origin = 'https://release-west-123.convex.cloud';
const version = '2.0.0';
const tag = 'v2.0.0-planner.1';
const names = ['Klaxon_2.0.0_x64-setup.exe', 'klaxon-2.0.0-arm64.apk',
  'klaxon-planner-2.0.0-1-x86_64.pkg.tar.zst', 'Klaxon_Planner_2.0.0_amd64.AppImage', 'release-manifest.json'];
const base = { event: 'workflow_dispatch', ref: 'refs/heads/main', commit, head: commit, onMain: true,
  version, tag, origin, sign: true, publish: false };
const publication = { ...base, publish: true, ref: 'refs/tags/' + tag, tagCommit: commit };

test('Planner source preflight rejects v1 and unassigned sources before reading remote release state', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'klaxon-source-channel-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('planner-release-source.mjs', import.meta.url));
  for (const klaxonReleaseChannel of ['v1-stable', undefined]) {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ version, klaxonReleaseChannel }));
    const result = spawnSync(process.execPath, [script, 'source'], {
      cwd, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_SHA: commit, GH_TOKEN: '' },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /release channel planner-prerelease/);
  }
});

test('only main signs without publication and only the exact main-reachable release tag can publish', () => {
  plannerDispatch(base);
  plannerDispatch(publication);
  for (const change of [{ sign: false }, { ref: 'refs/heads/main' }, { tagCommit: 'b'.repeat(40) },
    { head: 'b'.repeat(40) }, { onMain: false }, { event: 'pull_request' }, { publish: false },
    { ref: 'refs/tags/v2.0.0' }, { version: '2.0.1' }, { tag: 'v2.0.0-planner.0' }, { tag: 'v02.0.0-planner.1' }]) {
    assert.throws(() => plannerDispatch({ ...publication, ...change }));
  }
  assert.throws(() => plannerDispatch({ ...base, ref: 'refs/heads/topic' }));
});

test('production signing requires independent agreement on a canonical non-fixture origin', () => {
  plannerDispatch(base, { signing: true, approvedOrigin: origin });
  for (const approvedOrigin of ['', 'https://other.convex.cloud', undefined]) {
    assert.throws(() => plannerDispatch(base, { signing: true, approvedOrigin }));
  }
  for (const bad of ['https://offline-proof-v2.convex.cloud', 'https://synthetic-west.convex.cloud', origin + '/']) {
    assert.throws(() => plannerDispatch({ ...base, origin: bad }, { signing: true, approvedOrigin: bad }));
  }
  assert.throws(() => plannerDispatch({ ...base, sign: false }, { signing: true, approvedOrigin: origin }));
});

const stable = { tag_name: 'v1.0.0', prerelease: false, draft: false, id: 1 };
const earlier = { tag_name: 'v1.1.0-planner.1', prerelease: true, draft: false, id: 2 };
const previous = (priorVersion, planner) => ({ version: priorVersion, android: { versionCode: planner ? 150 : 100 } });
const current = { version, tag, android: { versionCode: 151 } };
test('requires a new version and Android code across both release lines', () => {
  checkPlannerHistory(current, [stable, earlier], previous);
  for (const other of [{ ...earlier, tag_name: 'v2.0.0-planner.2' }, { ...stable, tag_name: 'v3.0.0' },
    { ...earlier, tag_name: tag, draft: true }]) {
    assert.throws(() => checkPlannerHistory(current, [stable, other], previous));
  }
  assert.throws(() => checkPlannerHistory({ ...current, android: { versionCode: 150 } }, [stable, earlier], previous));
  assert.throws(() => checkPlannerHistory(current, [stable], () => ({ version: '0.0.1' })));
});

test('only the verified five-file prerelease draft can be made visible', () => {
  const files = names.map((file, index) => ({ file, size: 1 + index, sha256: String(index).repeat(64) }));
  const draft = { id: 5, draft: true, prerelease: true, tag_name: tag, target_commitish: commit,
    assets: files.map((asset, index) => ({ name: asset.file, size: asset.size, id: index + 1, state: 'uploaded', digest: 'sha256:' + asset.sha256 })) };
  verifyPlannerDraft(draft, { tag, version, sourceCommit: commit, verifiedAssets: files }, 5);
  for (const bad of [{ draft: false }, { prerelease: false }, { make_latest: true }, { id: 6 }, { target_commitish: 'main' },
    { assets: draft.assets.slice(1) }, { assets: [...draft.assets, draft.assets[0]] },
    { assets: draft.assets.filter(a => a.name !== names[2]) },
    { assets: draft.assets.map(a => a.name === names[3] ? { ...a, digest: draft.assets[2].digest } : a) },
    { assets: draft.assets.map(a => ({ ...a, digest: null })) }]) {
    assert.throws(() => verifyPlannerDraft({ ...draft, ...bad }, { tag, version, sourceCommit: commit, verifiedAssets: files }, 5));
  }
});

for (const scenario of ['success', 'legacy report', 'extra receipt', 'changed staged Arch package', 'changed AppImage download',
  'ambiguous v1 APK', 'download changed', 'latest changed', 'draft asset changed',
  'renamed Planner asset', 'digestless v1 differs', 'digestless v1 matches', 'digestless v1 replaced',
  'publication response lost', 'publication refused', 'publication readback unavailable',
  'latest changed after publication', 'release target changed after publication']) {
  test('offline publication sequence: ' + scenario, async t => {
    const temp = await mkdtemp(join(tmpdir(), 'klaxon-planner-publish-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const dir = join(temp, 'planner-final');
    await mkdir(dir);
    const verifiedAssets = [];
    for (const name of names) {
      const file = join(dir, name);
      await writeFile(file, 'verified ' + name);
      verifiedAssets.push(await fingerprint(file));
    }
    const report = { sourceCommit: commit, tag, version, origin, verifiedAssets };
    if (scenario === 'legacy report') report.verifiedAssets = [verifiedAssets[0], verifiedAssets[1], verifiedAssets.at(-1)];
    if (scenario === 'extra receipt') await writeFile(join(dir, 'linux.json'), '{}');
    if (scenario === 'changed staged Arch package') await writeFile(join(dir, names[2]), 'changed');
    await writeFile(join(temp, 'verified-planner.json'), JSON.stringify(report));
    const assets = verifiedAssets.map((a, i) => ({ id: 10 + i, name: a.file, size: a.size, digest: 'sha256:' + a.sha256,
      state: 'uploaded', browser_download_url: 'https://github.test/' + a.file }));
    const latest = { ...stable, target_commitish: 'main', assets: assets.slice(0, 2).map(a => ({ ...a,
      name: a.name.replace('2.0.0', '1.0.0'), id: a.id + 20,
      digest: 'sha256:' + createHash('sha256').update(Buffer.alloc(a.size)).digest('hex') })) };
    const stableInstaller = latest.assets[0];
    const stableDigest = stableInstaller.digest.slice(7);
    if (scenario === 'renamed Planner asset') stableInstaller.digest = assets[0].digest;
    if (scenario.startsWith('digestless')) stableInstaller.digest = null;
    if (scenario === 'ambiguous v1 APK') latest.assets.unshift({ ...assets[1], id: 99 });
    let draft;
    let readStable = false;
    let downloaded = false;
    let published = false;
    let publishCalls = 0;
    const checks = [];
    const check = options => { checks.push(options); return { version, tag, commit }; };
    const cli = async (...args) => {
      if (args[0] === 'release' && args[1] === 'create') {
        assert.equal(args[2], tag);
        for (const flag of ['--draft', '--verify-tag', '--prerelease', '--latest=false']) assert.ok(args.includes(flag));
        assert.deepEqual(args.slice(-names.length), names.map(name => join(dir, name)));
        draft = { id: 2, tag_name: tag, target_commitish: commit, prerelease: true, draft: true, assets };
      } else if (args[0] === 'release' && args[1] === 'download' && args[2] === stable.tag_name) {
        assert.equal(draft, undefined);
        assert.deepEqual(args.slice(3, -1), ['--repo', 'owner/project', '--pattern', stableInstaller.name, '--dir']);
        assert.equal(readStable, false);
        readStable = true;
        const file = join(args.at(-1), stableInstaller.name);
        if (scenario === 'digestless v1 matches') await copyFile(join(dir, names[0]), file);
        else await writeFile(file, Buffer.alloc(stableInstaller.size));
      } else if (args[0] === 'release' && args[1] === 'download') {
        assert.equal(args[2], tag);
        const output = args[args.indexOf('--dir') + 1];
        for (const name of names) await copyFile(join(dir, name), join(output, name));
        if (scenario === 'download changed') await writeFile(join(output, names[0]), 'replaced');
        if (scenario === 'changed AppImage download') await writeFile(join(output, names[3]), 'replaced');
        downloaded = true;
      } else {
        assert.deepEqual(args, ['api', '--method', 'PATCH', 'repos/owner/project/releases/2', '-F', 'draft=false',
          '-F', 'prerelease=true', '-f', 'make_latest=false']);
        assert.ok(downloaded && draft.draft);
        const baseline = JSON.parse(await readFile(join(temp, 'planner-before-publication.json'), 'utf8'));
        assert.equal(baseline.draftId, draft.id);
        assert.deepEqual(baseline.latestV1Before, latest);
        assert.equal(++publishCalls, 1);
        if (scenario === 'publication refused') throw Error('Publication refused');
        published = true;
        draft = { ...draft, draft: false };
        if (scenario === 'publication response lost' || scenario === 'publication readback unavailable') {
          throw Error('Connection interrupted');
        }
      }
    };
    const read = path => {
      if (path === 'releases/latest' && readStable && scenario === 'digestless v1 replaced') return { ...latest, id: 19 };
      if (published && scenario === 'publication readback unavailable') throw Error('Readback unavailable');
      if (published && path === 'releases/latest' && scenario === 'latest changed after publication') return { ...latest, id: 9 };
      if (path === 'releases/latest') return downloaded && scenario === 'latest changed' ? { ...latest, id: 9 } : latest;
      if (path === 'releases/2') return downloaded && scenario === 'draft asset changed' ? { ...draft, assets: assets.slice(1) } : draft;
      assert.equal(path, 'releases/tags/' + tag);
      if (!published && scenario === 'publication refused') throw Error('No published release for this tag');
      assert.ok(published);
      if (scenario === 'release target changed after publication') return { ...draft, target_commitish: 'b'.repeat(40) };
      return draft;
    };
    const operation = publishPlanner({ temp, repo: 'owner/project', origin, check, read, list: () => [draft, latest], cli });
    const refusal = {
      'legacy report': /unexpected Planner release assets/,
      'extra receipt': /unexpected Planner release file set/i,
      'changed staged Arch package': /release file changed: .*pkg\.tar\.zst/,
      'ambiguous v1 APK': /v1.*ambiguous updater assets/i,
      'renamed Planner asset': /v1.*Planner installer/i,
      'digestless v1 matches': /v1.*Planner installer/i,
      'digestless v1 replaced': /v1 changed during download/i,
    }[scenario];
    if (refusal) {
      await assert.rejects(operation, refusal);
      assert.equal(draft, undefined);
      assert.equal(publishCalls, 0);
      return;
    }
    if (['success', 'publication response lost', 'digestless v1 differs'].includes(scenario)) {
      const result = await operation;
      assert.ok(published);
      assert.equal(result.planner.id, 2);
      assert.equal(result.latestV1.id, latest.id);
      const saved = JSON.parse(await readFile(join(temp, 'planner-publication.json'), 'utf8'));
      assert.deepEqual(saved.latestV1Before, saved.latestV1After);
      assert.deepEqual(checks, [{ signing: true }, { signing: true, ownDraft: 2 }]);
    } else {
      await assert.rejects(operation);
      assert.ok(downloaded);
      if (!published) assert.ok(draft.draft);
      else assert.ok(['publication readback unavailable', 'latest changed after publication', 'release target changed after publication'].includes(scenario));
    }
    if (publishCalls) {
      assert.deepEqual(JSON.parse(await readFile(join(temp, 'planner-before-publication.json'), 'utf8')), {
        draftId: 2, sourceCommit: commit, version, tag, verifiedAssets, latestV1Before: latest,
        ...(scenario === 'digestless v1 differs' && { downloadedV1Assets: [{
          id: stableInstaller.id, file: stableInstaller.name, size: stableInstaller.size, sha256: stableDigest,
        }] }),
      });
    } else {
      assert.ok(!published && draft.draft);
      assert.ok(['download changed', 'changed AppImage download', 'latest changed', 'draft asset changed'].includes(scenario));
    }
  });
}
