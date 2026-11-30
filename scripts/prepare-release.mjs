import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { checkVersions } from './verify.mjs';
import { androidVersionCode } from './release-check.mjs';

export async function requireSourceChannel(expected) {
  const { klaxonReleaseChannel } = JSON.parse(await readFile('package.json', 'utf8'));
  if (klaxonReleaseChannel !== expected) throw Error(`This workflow requires source release channel ${expected}`);
}

export function selectBuild(runs, commit) {
  return runs.filter(run => run.head_sha === commit && run.head_branch === 'main'
    && ['push', 'workflow_dispatch'].includes(run.event)
    && run.status === 'completed' && run.conclusion === 'success')
    .sort((a, b) => b.id - a.id)[0]?.id ?? null;
}

export function requireReleaseRef(publish, refType, refName, tag) {
  if (publish && (refType !== 'tag' || refName !== tag)) {
    throw Error('Publication requires the matching version tag on main');
  }
  if (!publish && (refType !== 'branch' || refName !== 'main')) {
    throw Error('Nonpublishing signing checks require the main branch');
  }
}

export function requireNewer(version, previousTag, currentAndroid, previousAndroid) {
  const parse = value => {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) throw Error(`Invalid release version: ${value}`);
    return value.split('.').map(Number);
  };
  const current = parse(version);
  const previousVersion = previousTag.replace(/^v/, '');
  const previous = parse(previousVersion);
  const different = current.findIndex((part, i) => part !== previous[i]);
  if (different < 0 || current[different] < previous[different]) throw Error('A published update must have a strictly newer version');
  const currentCode = androidVersionCode(version, currentAndroid);
  const previousCode = androidVersionCode(previousVersion, previousAndroid);
  if (currentCode <= previousCode) {
    throw Error(`Android versionCode ${currentCode} must be strictly greater than ${previousTag}'s ${previousCode}`);
  }
}

export function releaseNotes(changelog, version) {
  const heading = new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\] [—-] \\d{4}-\\d{2}-\\d{2}\\s*$`, 'm');
  const match = heading.exec(changelog);
  if (!match) throw Error(`Missing dated changelog entry for ${version}`);
  const notes = changelog.slice(match.index + match[0].length).split(/^## /m)[0].trim();
  if (!notes) throw Error('Release notes must not be empty');
  return notes;
}

export function verifyRemoteTags(remote, commits) {
  const lines = execFileSync('git', ['ls-remote', '--tags', remote, 'refs/tags/v*'], { encoding: 'utf8' });
  const refs = new Map(lines.trim().split('\n').filter(Boolean).map(line => {
    const [sha, name] = line.trim().split(/\s+/);
    return [name, sha];
  }));
  for (const [tag, commit] of commits) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid tag or source commit');
    const ref = `refs/tags/${tag}`;
    const actual = refs.get(`${ref}^{}`) ?? refs.get(ref);
    if (actual !== commit) throw Error(`Remote tag is missing or moved; ${tag} must match ${commit}`);
  }
}

async function main() {
  const { GITHUB_REPOSITORY: repository, GH_TOKEN: token, GITHUB_OUTPUT: output } = process.env;
  if (!repository || !token || !output) throw Error('This preflight runs inside GitHub Actions');
  await requireSourceChannel('v1-stable');
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const commit = git(['rev-parse', 'HEAD']);
  git(['merge-base', '--is-ancestor', commit, 'origin/main']);
  const version = await checkVersions();
  const tag = `v${version}`;
  const publish = process.env.PUBLISH_RELEASE === 'true';
  const finalCheck = process.argv.includes('--final-check');
  requireReleaseRef(publish, process.env.GITHUB_REF_TYPE, process.env.GITHUB_REF_NAME, tag);
  const api = async path => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw Error(`GitHub API ${response.status} for ${path}`);
    return response.json();
  };
  if (publish) {
    if (!finalCheck && await api(`releases/tags/${tag}`)) throw Error(`${tag} already exists; releases are never overwritten`);
    const commits = new Map([[tag, commit]]);
    const configPath = 'src-tauri/tauri.conf.json';
    const current = JSON.parse(await readFile(configPath, 'utf8'));
    // Users can have installed any stable release, including one no longer designated latest.
    for (let page = 1; ; page++) {
      const releases = await api(`releases?per_page=100&page=${page}`);
      if (!Array.isArray(releases)) throw Error('Unable to list previous releases');
      for (const release of releases) {
        if (release.draft || release.prerelease) continue;
        const previousTag = release.tag_name;
        if (!/^v\d+\.\d+\.\d+$/.test(previousTag)) throw Error('Invalid previous release tag');
        const previousCommit = git(['rev-parse', '--verify', `refs/tags/${previousTag}^{commit}`]);
        const previous = JSON.parse(git(['show', `${previousCommit}:${configPath}`]));
        if (`v${previous.version}` !== previousTag) throw Error('Previous Android configuration does not match its release tag');
        requireNewer(version, previousTag, current.bundle?.android, previous.bundle?.android);
        commits.set(previousTag, previousCommit);
      }
      if (releases.length < 100) break;
    }
    verifyRemoteTags('origin', commits);
  }
  if (finalCheck) {
    if (!publish) throw Error('Final publication check requires PUBLISH_RELEASE=true');
    return;
  }
  await writeFile('release-notes.md', releaseNotes(await readFile('CHANGELOG.md', 'utf8'), version));
  let runId;
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await api(`actions/workflows/build.yml/runs?head_sha=${commit}&per_page=100`);
    runId = selectBuild(result?.workflow_runs ?? [], commit);
    if (runId) break;
    console.log('Waiting for a successful Build workflow for this exact main commit...');
    await setTimeout(15000);
  }
  if (!runId) throw Error('No successful matching Build run. Run Build on main, then retry this workflow.');
  const artifacts = await api(`actions/runs/${runId}/artifacts`);
  for (const name of ['klaxon-windows-x64', 'klaxon-android-arm64-unsigned']) {
    if (!artifacts?.artifacts.some(item => item.name === name && !item.expired)) {
      throw Error(`${name} expired or missing. Run Build on main again before releasing.`);
    }
  }
  await appendFile(output, `commit=${commit}\nversion=${version}\ntag=${tag}\nbuild_run=${runId}\npublish=${publish}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
