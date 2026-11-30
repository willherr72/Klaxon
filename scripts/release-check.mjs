import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkVersions, repositoryRoot } from './verify.mjs';
import { inspectWindowsPayload, validateWindowsVersion } from './windows-payload.mjs';

export { validateWindowsVersion };

const productionCertificate = 'd2464b90aecb56ac935fb44bad67a8388c618f8ef906996a20cde0f57ebc0fe5';
function requireThat(condition, message) { if (!condition) throw new Error(message); }
export function assetName(platform, version) {
  return platform === 'windows' ? `Klaxon_${version}_x64-setup.exe` : `klaxon-${version}-arm64.apk`;
}
function validateAndroidFields(metadata, version, versionCode, allowUnsigned = false) {
  requireThat(metadata.package === 'com.klaxon.app', 'APK package must be com.klaxon.app');
  requireThat(metadata.versionName === version, 'APK versionName mismatch');
  requireThat(metadata.versionCode === versionCode, 'APK versionCode mismatch');
  requireThat(Array.isArray(metadata.abis) && metadata.abis.length === 1 && metadata.abis[0] === 'arm64-v8a', 'APK must contain only arm64-v8a native code');
  if (!allowUnsigned) {
    requireThat(metadata.signatureVerified === true, 'APK signature is not verified');
    requireThat(metadata.certificateSha256 === productionCertificate, 'APK signing certificate does not match the production identity');
  }
}

export function verifyProductionApkSignature(signature) {
  requireThat(typeof signature === 'string' && /^Verifies\s*$/m.test(signature), 'APK signature verification did not succeed');
  requireThat(/^Number of signers: 1\s*$/m.test(signature), 'APK must have exactly one signer');
  const certificates = [...signature.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9]{64})\s*$/gm)];
  requireThat(certificates.length === 1, 'APK must have exactly one signing certificate');
  requireThat(certificates[0][1].toLowerCase() === productionCertificate, 'APK signing certificate does not match the production identity');
  return productionCertificate;
}

export function validateAndroidMetadata(badging, signature, version, versionCode, allowUnsigned = false) {
  const packageLine = badging.match(/^package: (.+)$/m)?.[1] ?? '';
  const field = name => packageLine.match(new RegExp(`(?:^| )${name}='([^']*)'`))?.[1];
  const nativeLine = badging.match(/^\s*native-code:\s*(.+)$/m)?.[1] ?? '';
  const metadata = {
    package: field('name'), versionName: field('versionName'), versionCode: Number(field('versionCode')),
    abis: [...nativeLine.matchAll(/'([^']+)'/g)].map(match => match[1]),
    signatureVerified: false, certificateSha256: null,
  };
  if (!allowUnsigned) {
    metadata.certificateSha256 = verifyProductionApkSignature(signature);
    metadata.signatureVerified = true;
  }
  validateAndroidFields(metadata, version, versionCode, allowUnsigned);
  return metadata;
}


export function androidVersionCode(version, android = {}) {
  requireThat(!(android.autoIncrementVersionCode || android['auto-increment-version-code']),
    'Release validation requires deterministic Android versionCode');
  // Tauri's default uses three decimal places each for the minor and patch.
  const [major, minor, patch] = version.split('.').map(Number);
  const code = android.versionCode ?? android['version-code'] ?? major * 1_000_000 + minor * 1000 + patch;
  requireThat(Number.isSafeInteger(code) && code > 0 && code <= 2_100_000_000, 'Invalid Android versionCode');
  return code;
}

export function checkAndroidReleaseFlags(manifestTree) {
  // aapt prints an element's own attributes before any child elements.
  const apps = [...manifestTree.matchAll(/^[ \t]*E: application \(line=\d+\)[ \t]*\r?\n((?:[ \t]+A:[^\n]*(?:\n|$))*)/gm)];
  requireThat(apps.length === 1, 'Expected one application in the compiled Android manifest');
  // Match framework resource IDs so the XML namespace prefix can vary.
  for (const attribute of apps[0][1].split(/\r?\n/)) {
    const flag = /^\s*A: [^\s(]+\((0x0101000f|0x01010272)\)=(.*)$/.exec(attribute);
    if (flag) {
      const name = flag[1] === '0x0101000f' ? 'debuggable' : 'testOnly';
      requireThat(flag[2].trim() === '(type 0x12)0x0', 'Release APK must omit android:' + name + ' or set it to false');
    }
  }
}

async function fileMetadata(file) {
  const info = await stat(file);
  requireThat(info.isFile() && info.size > 0, `Artifact must be a nonempty file: ${file}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { file: basename(file), size: info.size, sha256: hash.digest('hex') };
}

export async function verifyUnsignedBuildReport({ file, badging, version, versionCode, commit }, report) {
  requireThat(basename(file) === assetName('android', version), 'Unexpected unsigned APK filename');
  const metadata = validateAndroidMetadata(badging, null, version, versionCode, true);
  const inspected = { schemaVersion: 1, platform: 'android', version, commit, ...await fileMetadata(file), ...metadata };
  requireThat(isDeepStrictEqual(report, inspected), 'Unsigned APK does not match its source-bound build report');
}

export async function createManifest({ windowsFile, windowsReport, androidFile, androidReport, version, versionCode, tag, commit }) {
  requireThat(tag === `v${version}`, 'Release tag mismatch');
  requireThat(/^[a-f0-9]{40}$/.test(commit ?? ''), 'A full lowercase source commit SHA is required');
  const assets = [];
  for (const [platform, file, reportPath] of [['windows', windowsFile, windowsReport], ['android', androidFile, androidReport]]) {
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    const actual = await fileMetadata(file);
    requireThat(report.schemaVersion === 1 && report.platform === platform, `Invalid ${platform} report`);
    requireThat(report.version === version, `${platform} report version mismatch`);
    requireThat(report.commit === commit, `${platform} report source commit mismatch`);
    requireThat(actual.file === assetName(platform, version) && report.file === actual.file, `${platform} asset name mismatch`);
    requireThat(report.sha256 === actual.sha256 && report.size === actual.size, `${platform} artifact hash/size mismatch`);
    if (platform === 'windows') {
      validateWindowsVersion(report.fileVersion, version);
      const payload = report.payload;
      requireThat(payload?.file === 'klaxon.exe' && payload.architecture === 'x64' &&
        payload.fileVersion === report.fileVersion && /^[a-f0-9]{64}$/.test(payload.sha256), 'Invalid Windows planner payload metadata');
    }
    else validateAndroidFields(report, version, versionCode);
    assets.push(report);
  }
  return { schemaVersion: 1, version, tag, commit, assets };
}

export function verifyUploadedDraft(manifestBytes, uploaded, { version, tag, commit }) {
  const manifest = JSON.parse(manifestBytes);
  requireThat(tag === `v${version}` && manifest.version === version && manifest.tag === tag && manifest.commit === commit,
    'Release manifest does not match the selected version, tag and source commit');
  requireThat(uploaded.draft === true && uploaded.prerelease === false && uploaded.tag_name === tag,
    'Expected a stable release draft for the selected tag');
  requireThat(manifest.schemaVersion === 1 && Array.isArray(manifest.assets) && manifest.assets.length === 2,
    'Expected a validated two-asset release manifest');
  const expected = ['windows', 'android'].map(platform => {
    const name = assetName(platform, version);
    const asset = manifest.assets.find(item => item.file === name);
    requireThat(asset && Number.isSafeInteger(asset.size) && asset.size > 0 && /^[a-f0-9]{64}$/.test(asset.sha256),
      `Missing or invalid release manifest entry for ${name}`);
    return asset;
  });
  expected.push({
    file: 'release-manifest.json', size: manifestBytes.length,
    sha256: createHash('sha256').update(manifestBytes).digest('hex'),
  });
  requireThat(Array.isArray(uploaded.assets) && uploaded.assets.length === expected.length,
    'Draft must contain exactly the installer, APK and release manifest');
  for (const file of expected) {
    const actual = uploaded.assets.find(asset => asset.name === file.file);
    requireThat(actual?.state === 'uploaded' && actual.size === file.size && actual.digest === `sha256:${file.sha256}`,
      `Missing, incomplete or mismatched draft asset: ${file.file}`);
  }
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, env, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  requireThat(result.status === 0, `${basename(command)} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout;
}

function releaseBadging(aapt, file) {
  const path = resolve(file);
  checkAndroidReleaseFlags(run(aapt, ['dump', 'xmltree', path, 'AndroidManifest.xml']));
  return run(aapt, ['dump', 'badging', path]);
}

export function windowsFileVersion(file, version) {
  const parts = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; $info = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:KLAXON_INSTALLER_CHECK_PATH); '{0}.{1}.{2}.{3}' -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart"],
    { ...process.env, KLAXON_INSTALLER_CHECK_PATH: resolve(file) });
  return validateWindowsVersion(parts.trim(), version);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    tag: { type: 'string' }, commit: { type: 'string' }, file: { type: 'string' }, output: { type: 'string' },
    aapt: { type: 'string' }, apksigner: { type: 'string' }, 'allow-unsigned': { type: 'boolean' },
    'windows-file': { type: 'string' }, 'windows-report': { type: 'string' }, 'windows-binary': { type: 'string' },
    'android-file': { type: 'string' }, 'android-report': { type: 'string' },
  } });
  requireThat(positionals.length === 1 && ['versions', 'windows', 'android', 'pre-sign-android', 'manifest'].includes(positionals[0]), 'Use versions, windows, android, pre-sign-android, or manifest');
  const mode = positionals[0];
  const version = await checkVersions(repositoryRoot, values.tag);
  if (mode === 'versions') { console.log(version); return; }
  const commit = values.commit ?? process.env.GITHUB_SHA;
  requireThat(/^[a-f0-9]{40}$/.test(commit ?? ''), 'Pass --commit with the full lowercase source commit SHA (or set GITHUB_SHA)');
  const config = JSON.parse(await readFile(join(repositoryRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  const versionCode = androidVersionCode(version, config.bundle?.android);
  if (mode === 'pre-sign-android') {
    for (const flag of ['file', 'android-report', 'aapt']) requireThat(values[flag], `--${flag} is required`);
    const file = resolve(values.file);
    const badging = releaseBadging(values.aapt, file);
    const unsigned = JSON.parse(await readFile(values['android-report'], 'utf8'));
    await verifyUnsignedBuildReport({ file, badging, version, versionCode, commit }, unsigned);
    const inspector = fileURLToPath(new URL('./unsigned_apk.py', import.meta.url));
    run(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', inspector, file]);
    console.log('Verified source-bound unsigned Android release input.');
    return;
  }
  requireThat(values.output, '--output is required');
  let report;
  if (mode === 'manifest') {
    requireThat(!values['allow-unsigned'], 'Publication manifest cannot allow unsigned APKs');
    for (const flag of ['windows-file', 'windows-report', 'android-file', 'android-report', 'tag']) requireThat(values[flag], `--${flag} is required`);
    report = await createManifest({ windowsFile: values['windows-file'], windowsReport: values['windows-report'], androidFile: values['android-file'], androidReport: values['android-report'], version, versionCode, tag: values.tag, commit });
  } else {
    requireThat(values.file, '--file is required');
    requireThat(basename(values.file) === assetName(mode, version), `Expected asset name ${assetName(mode, version)}`);
    let metadata;
    let inspected;
    if (mode === 'windows') {
      requireThat(process.platform === 'win32', 'Windows installer validation requires Windows');
      inspected = await fileMetadata(values.file);
      const compiled = values['windows-binary'] ?? join(repositoryRoot, 'src-tauri/target/release/klaxon.exe');
      const fileVersion = windowsFileVersion(values.file, version);
      const payloadVersion = windowsFileVersion(compiled, version);
      const sha256 = await inspectWindowsPayload(values.file, compiled);
      metadata = { fileVersion, payload: { file: 'klaxon.exe', architecture: 'x64', fileVersion: payloadVersion, sha256 } };
    } else {
      requireThat(values.aapt, '--aapt is required');
      const badging = releaseBadging(values.aapt, values.file);
      let signature = null;
      if (!values['allow-unsigned']) {
        requireThat(values.apksigner, '--apksigner is required for signed validation');
        const args = ['verify', '--verbose', '--print-certs', resolve(values.file)];
        // Run the JAR behind the Windows batch wrapper, keeping paths out of a shell.
        signature = /\.bat$/i.test(values.apksigner)
          ? run(process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java.exe') : 'java', ['-jar', join(dirname(values.apksigner), 'lib', 'apksigner.jar'), ...args])
          : run(values.apksigner, args);
      }
      metadata = validateAndroidMetadata(badging, signature, version, versionCode, values['allow-unsigned']);
    }
    const artifact = await fileMetadata(values.file);
    if (inspected) requireThat(isDeepStrictEqual(artifact, inspected), 'Windows installer changed during inspection');
    report = { schemaVersion: 1, platform: mode, version, commit, ...artifact, ...metadata };
  }
  await mkdir(dirname(resolve(values.output)), { recursive: true });
  await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
