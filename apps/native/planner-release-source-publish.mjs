import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint } from './inspect-candidate-pair.mjs';
import { checkV1InstallerContents, latestV1, plannerReleaseNames, verifyPlannerPrerelease } from './planner-prerelease-check.mjs';
import { allReleases, api, checkSource, gh, verifyPlannerDraft } from './planner-release-source.mjs';

async function verifyReleaseFiles(dir, names, verifiedAssets) {
  const entries = await readdir(dir, { withFileTypes: true });
  assert.deepEqual(entries.map(entry => entry.name).sort(), names.toSorted(), 'Unexpected Planner release file set');
  assert.ok(entries.every(entry => entry.isFile()), 'Expected regular Planner release files');
  const files = names.map(name => join(dir, name));
  for (const file of files) {
    const digest = await fingerprint(file);
    assert.deepEqual(digest, verifiedAssets.find(a => a.file === digest.file), `Planner release file changed: ${digest.file}`);
  }
  return files;
}

export async function publishPlanner({ temp, repo, origin, check = checkSource, list = allReleases, read = api, cli = gh }) {
  const { version, tag, commit } = await check({ signing: true });
  const report = JSON.parse(await readFile(join(temp, 'verified-planner.json'), 'utf8'));
  assert.equal(report.sourceCommit, commit);
  assert.equal(report.version, version);
  assert.equal(report.tag, tag);
  assert.equal(report.origin, origin);
  const names = plannerReleaseNames(version);
  assert.deepEqual(report.verifiedAssets.map(a => a.file).sort(), names.toSorted(), 'Incomplete or unexpected Planner release assets');
  const files = await verifyReleaseFiles(join(temp, 'planner-final'), names, report.verifiedAssets);
  const latestV1Before = read('releases/latest');
  const before = latestV1(latestV1Before, 'Latest v1 before creating draft');
  const downloadedV1Assets = [];
  const missing = checkV1InstallerContents(before, report.verifiedAssets);
  if (missing.length) {
    const dir = await mkdtemp(join(temp, 'stable-installers-'));
    for (const { id, file, size } of missing) {
      await cli('release', 'download', before.tag, '--repo', repo, '--pattern', file, '--dir', dir);
      const actual = await fingerprint(join(dir, file));
      assert.equal(actual.size, size, 'Downloaded v1 installer size differs from the release record');
      downloadedV1Assets.push({ id, ...actual });
    }
    assert.deepEqual(latestV1(read('releases/latest'), 'Latest v1 after download'), before, 'Latest v1 changed during download');
    assert.equal(checkV1InstallerContents(before, report.verifiedAssets, downloadedV1Assets).length, 0,
      'Missing downloaded v1 installer digest');
  }
  await cli('release', 'create', tag, '--repo', repo, '--verify-tag', '--draft', '--prerelease', '--latest=false',
    '--target', commit, '--title', 'Klaxon Planner ' + version, '--notes-file', join(temp, 'planner-notes.md'), ...files);
  const drafts = list().filter(r => r.tag_name === tag);
  assert.equal(drafts.length, 1, 'Expected only the newly created draft');
  const draftId = drafts[0].id;
  const releasePath = 'releases/' + draftId;
  verifyPlannerDraft(read(releasePath), report, draftId);
  const downloaded = await mkdtemp(join(temp, 'uploaded-planner-'));
  await cli('release', 'download', tag, '--repo', repo, '--dir', downloaded);
  await verifyReleaseFiles(downloaded, names, report.verifiedAssets);
  await check({ signing: true, ownDraft: draftId });
  assert.deepEqual(latestV1(read('releases/latest'), 'Latest v1 before publishing'), before, 'Latest v1 changed before publication');
  verifyPlannerDraft(read(releasePath), report, draftId);
  const baseline = { draftId, sourceCommit: commit, version, tag, verifiedAssets: report.verifiedAssets, latestV1Before };
  if (downloadedV1Assets.length) baseline.downloadedV1Assets = downloadedV1Assets;
  await writeFile(join(temp, 'planner-before-publication.json'), JSON.stringify(baseline, null, 2) + '\n', { flag: 'wx' });
  let publicationError;
  try {
    await cli('api', '--method', 'PATCH', 'repos/' + repo + '/' + releasePath, '-F', 'draft=false', '-F', 'prerelease=true', '-f', 'make_latest=false');
  } catch (error) {
    publicationError = error;
  }
  // The update can commit even if its reply is lost. Verify the same postconditions in both cases.
  try {
    const evidence = { ...baseline, plannerRelease: read('releases/tags/' + tag), latestV1After: read('releases/latest') };
    await writeFile(join(temp, 'planner-publication.json'), JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    return verifyPlannerPrerelease(evidence);
  } catch (error) {
    if (publicationError) throw new AggregateError([publicationError, error], 'Could not confirm Planner publication. Inspect the retained release evidence.');
    throw error;
  }
}

if (import.meta.main) {
  assert.equal(process.env.PLANNER_PUBLISH, 'true');
  const result = await publishPlanner({ temp: process.env.RUNNER_TEMP, repo: process.env.GITHUB_REPOSITORY,
    origin: process.env.KLAXON_PLANNER_RELEASE_ORIGIN });
  console.log(JSON.stringify(result, null, 2));
}
