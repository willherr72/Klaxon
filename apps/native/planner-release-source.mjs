import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requireNewer, requireSourceChannel, releaseNotes } from '../../scripts/prepare-release.mjs';
import { checkVersions } from '../../scripts/verify.mjs';
import { requireDeploymentOrigin } from '../web/build-config.mjs';
import { latestV1 } from './planner-prerelease-check.mjs';

const numeric = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const planner = new RegExp('^v(' + numeric + ')-planner\\.[1-9]\\d*$');
const stable = new RegExp('^v(' + numeric + ')$');
const sha = /^[a-f0-9]{40}$/;

export function plannerDispatch(input, { signing = false, approvedOrigin } = {}) {
  const { event, ref, commit, head, onMain, version, tag, origin, sign, publish, tagCommit } = input;
  assert.equal(event, 'workflow_dispatch', 'Explicit manual dispatch required');
  assert.ok(sha.test(commit) && head === commit && onMain, 'Expected the exact dispatch commit on main');
  assert.ok(typeof version === 'string' && typeof tag === 'string' && tag.trim() === tag &&
    planner.exec(tag)?.[1] === version, 'Expected a version-matched Planner tag');
  requireDeploymentOrigin(origin, 'KLAXON_PLANNER_RELEASE_ORIGIN');
  if (sign || publish || signing) {
    assert.ok(!/(^|-)(?:offline|synthetic|fixture|example|demo|test)(?:-|$)/.test(new URL(origin).hostname.split('.')[0]),
      'Release signing requires an approved production deployment');
  }
  if (signing) assert.ok(sign && approvedOrigin === origin, 'Protected release approval must match the requested deployment');
  if (publish) {
    assert.ok(sign && ref === 'refs/tags/' + tag && tagCommit === commit, 'Publication requires signing and the exact existing tag on main');
  } else {
    assert.equal(ref, 'refs/heads/main', 'Nonpublishing checks require main');
  }
}

export function checkPlannerHistory(current, releases, readPrior, ownDraft) {
  for (const release of releases) {
    if (release.tag_name === current.tag) {
      assert.ok(ownDraft && release.id === ownDraft && release.draft && release.prerelease,
        'That Planner tag already has a release or draft');
      continue;
    }
    if (release.draft) continue;
    const isPlanner = planner.test(release.tag_name);
    if (release.prerelease && !isPlanner) continue;
    const priorVersion = (isPlanner ? planner : stable).exec(release.tag_name)?.[1];
    assert.ok(priorVersion && release.prerelease === isPlanner, 'Unexpected published release channel');
    const prior = readPrior(priorVersion, isPlanner, release.tag_name);
    assert.equal(prior.version, priorVersion, 'Previous tagged configuration has a different version');
    requireNewer(current.version, 'v' + priorVersion, current.android, prior.android);
  }
}

export function verifyPlannerDraft(draft, report, draftId) {
  assert.ok(Number.isSafeInteger(draftId) && draftId > 0 && draft.id === draftId && draft.draft === true && draft.prerelease === true &&
    (draft.make_latest === undefined || [false, 'false'].includes(draft.make_latest)) &&
    draft.tag_name === report.tag && draft.target_commitish === report.sourceCommit, 'Unexpected prerelease draft');
  const names = ['Klaxon_' + report.version + '_x64-setup.exe', 'klaxon-' + report.version + '-arm64.apk', 'release-manifest.json'];
  assert.deepEqual(report.verifiedAssets.map(a => a.file).sort(), names.toSorted());
  assert.deepEqual(draft.assets.map(a => a.name).sort(), names.toSorted());
  assert.equal(new Set(draft.assets.map(a => a.id)).size, names.length);
  for (const file of report.verifiedAssets) {
    const asset = draft.assets.find(a => a.name === file.file);
    assert.ok(Number.isSafeInteger(asset.id) && asset.id > 0 && asset.state === 'uploaded' && file.size > 0 &&
      file.size === asset.size && /^[a-f0-9]{64}$/.test(file.sha256) && asset.digest === 'sha256:' + file.sha256,
    'Draft asset differs from the signed publication report');
  }
}

export const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
export const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
export const apiPath = path => 'repos/' + process.env.GITHUB_REPOSITORY + '/' + path;
export const api = path => JSON.parse(gh('api', apiPath(path)));

function remoteTag(tag) {
  let object = api('git/ref/tags/' + tag).object;
  while (object.type === 'tag') {
    assert.match(object.sha, sha);
    object = api('git/tags/' + object.sha).object;
  }
  assert.ok(object.type === 'commit' && sha.test(object.sha), 'Expected a tag pointing to a commit');
  return object.sha;
}

export function allReleases() {
  const releases = [];
  for (let page = 1; ; page++) {
    const batch = api('releases?per_page=100&page=' + page);
    assert.ok(Array.isArray(batch), 'Expected a release page');
    releases.push(...batch);
    if (batch.length < 100) return releases;
  }
}

export async function checkSource({ signing = false, ownDraft } = {}) {
  const env = process.env;
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.match(env.GITHUB_SHA, sha);
  await requireSourceChannel('planner-prerelease');
  const commit = git('rev-parse', 'HEAD');
  const dispatchCommit = git('rev-parse', '--verify', env.GITHUB_SHA + '^{commit}');
  const main = api('git/ref/heads/main').object.sha;
  assert.match(main, sha);
  git('merge-base', '--is-ancestor', commit, main);
  const version = await checkVersions('apps/native', undefined, 'klaxon-v2');
  assert.equal(await checkVersions(), version, 'Root and Planner versions must agree for this release');
  const tag = env.PLANNER_TAG;
  assert.ok(planner.test(tag) && planner.exec(tag)[1] === version, 'Invalid Planner release tag');
  const publish = env.PLANNER_PUBLISH === 'true';
  plannerDispatch({ event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, commit: dispatchCommit, head: commit,
    onMain: true, version, tag, origin: env.KLAXON_PLANNER_RELEASE_ORIGIN, sign: env.PLANNER_SIGN === 'true', publish,
    tagCommit: publish ? remoteTag(tag) : undefined }, { signing, approvedOrigin: env.KLAXON_PLANNER_APPROVED_ORIGIN });
  const configPath = 'src-tauri/tauri.conf.json';
  const current = JSON.parse(await readFile(join('apps/native', configPath), 'utf8'));
  if (publish || signing) latestV1(api('releases/latest'), 'Latest stable v1 at release preflight');
  const releases = allReleases();
  checkPlannerHistory({ tag, version, android: current.bundle?.android }, releases, (_version, isPlanner, priorTag) => {
    const priorCommit = remoteTag(priorTag);
    assert.equal(git('rev-parse', '--verify', 'refs/tags/' + priorTag + '^{commit}'), priorCommit, 'Previous release tag moved');
    const prior = JSON.parse(git('show', priorCommit + ':' + (isPlanner ? 'apps/native/' : '') + configPath));
    return { version: prior.version, android: prior.bundle?.android };
  }, ownDraft);
  const notes = releaseNotes(await readFile('CHANGELOG.md', 'utf8'), version);
  return { version, tag, commit, notes };
}

if (import.meta.main) {
  assert.ok(['source', 'sign'].includes(process.argv[2]) && process.argv.length === 3);
  const { commit, version, notes } = await checkSource({ signing: process.argv[2] === 'sign' });
  await appendFile(process.env.GITHUB_OUTPUT, 'commit=' + commit + '\nversion=' + version + '\n');
  await writeFile(join(process.env.RUNNER_TEMP, 'planner-notes.md'), notes + '\n');
}
