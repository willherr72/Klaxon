import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const versionPattern = '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)';
const versionNumber = new RegExp(`^${versionPattern}$`);
const stableTag = new RegExp(`^v(${versionPattern})$`);
const plannerTag = new RegExp(`^v(${versionPattern})-planner\\.[1-9]\\d*$`);
const sha256 = /^[0-9a-f]{64}$/;
const releaseManifest = 'release-manifest.json';

export function requirePlannerTag(version, tag) {
  assert.ok(typeof version === 'string' && versionNumber.test(version), 'Expected a numeric Planner version');
  assert.ok(typeof tag === 'string' && tag.trim() === tag && plannerTag.exec(tag)?.[1] === version,
    'Expected a version-matched Planner prerelease tag');
}

function installerNames(version) {
  return [`Klaxon_${version}_x64-setup.exe`, `klaxon-${version}-arm64.apk`];
}

export function plannerLinuxPackages(version) {
  assert.ok(typeof version === 'string' && versionNumber.test(version), 'Expected a numeric Planner version');
  return [
    { platform: 'linux-arch', file: `klaxon-planner-${version}-1-x86_64.pkg.tar.zst` },
    { platform: 'linux-appimage', file: `Klaxon_Planner_${version}_amd64.AppImage` },
  ];
}

export function plannerReleaseNames(version) {
  return [...installerNames(version), ...plannerLinuxPackages(version).map(asset => asset.file), releaseManifest];
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function uploadedAssets(release, label) {
  assert.ok(Array.isArray(release.assets), `${label} asset list is missing`);
  const assets = new Map();
  const ids = new Set();
  for (const asset of release.assets) {
    const { id, name, size, state, digest = null, browser_download_url: url } = asset ?? {};
    assert.ok(positiveInteger(id) && typeof name === 'string' && name.length > 0 &&
      positiveInteger(size) && state === 'uploaded' && typeof url === 'string' && url.startsWith('https://') &&
      (digest === null || (typeof digest === 'string' && digest.startsWith('sha256:') && sha256.test(digest.slice(7)))),
    `${label} has missing, malformed or incomplete asset metadata`);
    assert.ok(!assets.has(name) && !ids.has(id), `${label} has duplicate asset names or IDs`);
    assets.set(name, { id, size, digest, url });
    ids.add(id);
  }
  return assets;
}

export function latestV1(release, label) {
  const version = typeof release?.tag_name === 'string' ? stableTag.exec(release.tag_name)?.[1] : undefined;
  assert.ok(version && positiveInteger(release.id) && release.draft === false && release.prerelease === false,
    `${label} must be a published stable release with a version tag`);
  assert.ok(typeof release.target_commitish === 'string' && release.target_commitish.trim().length > 0,
    `${label} is missing its release target`);
  const assets = uploadedAssets(release, label);
  assert.ok(installerNames(version).every(file => assets.has(file)), `${label} is missing a versioned updater asset`);
  // Shipped v1 clients try their running-version filename first, then match by suffix.
  for (const suffix of ['x64-setup.exe', '-arm64.apk']) {
    assert.equal([...assets.keys()].filter(name => name.endsWith(suffix)).length, 1,
      `${label} has ambiguous updater assets ending in ${suffix}`);
  }
  return { id: release.id, tag: release.tag_name, target: release.target_commitish, assets };
}

// A stable installer with a different size already differs byte-for-byte. When
// sizes match, use the published SHA-256 or return the v1 files that need hashing.
export function checkV1InstallerContents(latest, verifiedAssets, downloaded = []) {
  const installers = verifiedAssets.filter(asset => asset.file !== releaseManifest);
  const missing = [];
  for (const file of installerNames(latest.tag.slice(1))) {
    const { id, size, digest } = latest.assets.get(file);
    let hash = digest?.slice(7);
    if (!hash) {
      if (!installers.some(asset => asset.size === size)) continue;
      const match = downloaded.find(asset => asset.id === id && asset.file === file && asset.size === size);
      if (typeof match?.sha256 !== 'string' || !sha256.test(match.sha256)) {
        missing.push({ id, file, size });
        continue;
      }
      hash = match.sha256;
    }
    assert.ok(installers.every(asset => asset.sha256 !== hash), `Latest v1 asset ${file} contains a verified Planner installer`);
  }
  return missing;
}

// Inputs are saved REST responses and the sizes and SHA-256 digests of previously verified final files.
// A REST release record cannot prove signing or the Git ref's resolved commit.
export function verifyPlannerPrerelease({ version, tag, draftId, sourceCommit, verifiedAssets, plannerRelease, latestV1Before, latestV1After, downloadedV1Assets }) {
  requirePlannerTag(version, tag);
  assert.ok(positiveInteger(plannerRelease?.id) && plannerRelease.tag_name === tag &&
    plannerRelease.draft === false && plannerRelease.prerelease === true &&
    (plannerRelease.make_latest === undefined || [false, 'false'].includes(plannerRelease.make_latest)),
  'Expected the selected Planner tag to be a published prerelease outside latest');
  if (draftId !== undefined || sourceCommit !== undefined) {
    assert.ok(positiveInteger(draftId) && draftId === plannerRelease.id, 'Published release ID differs from the inspected draft');
    assert.ok(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit) &&
      plannerRelease.target_commitish === sourceCommit, 'Published release target differs from the inspected source commit');
  }

  const before = latestV1(latestV1Before, 'Latest v1 before publication');
  const after = latestV1(latestV1After, 'Latest v1 after publication');
  assert.ok(before.id !== plannerRelease.id && before.tag !== tag, 'Planner must have a separate release ID and tag from latest v1');
  assert.ok(before.id === after.id && before.tag === after.tag && before.target === after.target,
    'Latest v1 release ID, tag or target changed');
  assert.ok(isDeepStrictEqual(before.assets, after.assets), 'Latest v1 assets changed');

  assert.ok(Array.isArray(verifiedAssets), 'Expected verified Planner asset metadata');
  // Historical evidence can contain the original pair with or without a manifest.
  // Any larger set must include both Linux packages and the manifest.
  const names = verifiedAssets.length > 3 ? plannerReleaseNames(version) : installerNames(version);
  if (verifiedAssets.length === 3) names.push(releaseManifest);
  const approved = new Map();
  for (const asset of verifiedAssets) {
    const { file, size, sha256: digest } = asset ?? {};
    assert.ok(names.includes(file) && !approved.has(file) && positiveInteger(size) &&
      typeof digest === 'string' && sha256.test(digest), 'Unexpected, duplicate or unverified Planner asset');
    approved.set(file, { size, digest: `sha256:${digest}` });
  }
  const published = uploadedAssets(plannerRelease, 'Planner prerelease');
  assert.ok(approved.size === names.length && published.size === names.length, 'Planner asset set differs from verified files');
  for (const file of names) {
    const expected = approved.get(file);
    const actual = published.get(file);
    assert.ok(actual?.size === expected.size && actual.digest === expected.digest, `Planner asset does not match verified file ${file}`);
  }
  assert.equal(checkV1InstallerContents(before, verifiedAssets, downloadedV1Assets).length, 0,
    'Missing matching v1 installer digest for a same-size asset');
  return { planner: { id: plannerRelease.id, tag, version }, latestV1: { id: after.id, tag: after.tag } };
}

if (import.meta.main) {
  try {
    const files = process.argv.slice(2);
    assert.ok(files.length === 1 || files.length === 3,
      'Expected a publication evidence file, or a prepublication baseline followed by the Planner and latest release records');
    const [evidence, plannerRelease, latestV1After] = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
    if (files.length === 3) {
      assert.ok(evidence.draftId && evidence.sourceCommit, 'Missing prepublication draft ID or source commit');
      Object.assign(evidence, { plannerRelease, latestV1After });
    }
    console.log(JSON.stringify(verifyPlannerPrerelease(evidence), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
