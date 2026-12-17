import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateWindowsVersion } from '../../scripts/release-check.mjs';
import { verifyWindowsFileVersions, verifyWindowsPayload } from '../../scripts/windows-payload.mjs';
import { checkAndroidIdentity, fingerprint } from './inspect-candidate-pair.mjs';
import { androidOwnerPackage, ownerAndroidSettings } from './package-android-planner.mjs';
import { plannerLinuxPackages } from './planner-prerelease-check.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const applicationId = 'com.klaxon.planner';
const sha256 = /^[0-9a-f]{64}$/;
const lintTask = ':app:lintArm64Release';
const lintFile = 'android-release-lint.xml';

const checkLintXml = String.raw`
import re
import sys
from xml.etree import ElementTree as ET

class LintReportBuilder(ET.TreeBuilder):
    def doctype(self, name, public_id, system_id):
        raise ET.ParseError("unexpected document type")

try:
    parser = ET.XMLParser(target=LintReportBuilder())
    report = ET.fromstring(sys.stdin.buffer.read(), parser=parser)
except ET.ParseError:
    sys.exit("Malformed lint XML")

if (report.tag != "issues" or not re.fullmatch(r"[1-9][0-9]*", report.get("format", ""))
        or not re.fullmatch(r"lint\s+\S.*", report.get("by", ""))
        or (report.text or "").strip()):
    sys.exit("Incomplete lint report")

for issue in report:
    severity = issue.get("severity")
    if (issue.tag != "issue" or not issue.get("id", "").strip() or not issue.get("message", "").strip()
            or severity not in {"Fatal", "Error", "Warning", "Hint", "Information", "Ignore"}
            or issue.find(".//issue") is not None or (issue.tail or "").strip()):
        sys.exit("Incomplete lint issue")
    if severity in {"Fatal", "Error"}:
        sys.exit("Lint report contains Fatal or Error issues")
`;

function matchesFileReport(report, name) {
  return report?.file === name && Number.isSafeInteger(report.size) && report.size > 0 &&
    typeof report.sha256 === 'string' && sha256.test(report.sha256);
}

// Treat the Linux packages as opaque bytes. Only the trusted version selects paths.
export async function verifyPlannerLinuxInputs(linuxDir, { sourceCommit, version, origin }) {
  const packages = plannerLinuxPackages(version);
  const entries = await readdir(linuxDir, { withFileTypes: true });
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['linux.json', ...packages.map(pkg => pkg.file)].sort(),
    'Expected exactly the Linux receipt and both versioned packages');
  assert.ok(entries.every(entry => entry.isFile()), 'Linux inputs must be regular files');
  const receipt = JSON.parse(await readFile(join(linuxDir, 'linux.json'), 'utf8'));
  assert.ok(receipt?.sourceCommit === sourceCommit && receipt.version === version && receipt.origin === origin,
    'Expected a Linux receipt for the selected commit, version and origin');
  assert.ok(Array.isArray(receipt.assets) && receipt.assets.length === packages.length, 'Expected both Linux fingerprints');
  const verified = [];
  for (const { file } of packages) {
    const expected = receipt.assets.find(asset => asset?.file === file);
    assert.ok(matchesFileReport(expected, file), `Invalid Linux fingerprint for ${file}`);
    const actual = await fingerprint(join(linuxDir, file));
    assert.deepEqual(actual, expected, `Linux package does not match its receipt: ${file}`);
    verified.push(actual);
  }
  return verified;
}

function checkPairReport(pair, { sourceCommit, version, origin }) {
  assert.ok(pair?.kind === 'klaxon-owner-candidate-pair' && pair.distribution === 'side-by-side' &&
    pair.sourceCommit === sourceCommit && pair.version === version && pair.origin === origin,
  'Expected a side-by-side pair report for the selected commit, version and origin');
  assert.equal(pair.releaseLintSkipped, false, 'Pair report must record that Android release lint ran');
  const { android, windows, releaseLint } = pair;
  assert.ok(releaseLint?.task === lintTask && matchesFileReport(releaseLint, lintFile), 'Missing or invalid Android release lint report metadata');
  assert.ok(matchesFileReport(android, 'klaxon-planner-aarch64-unsigned.apk') &&
    android.applicationId === applicationId && android.abi === 'arm64-v8a' &&
    Number.isSafeInteger(android.versionCode) && android.versionCode > 0 && android.versionCode <= 2_100_000_000 &&
    Number.isSafeInteger(android.minSdkVersion) && android.minSdkVersion >= 26,
  'Invalid side-by-side Android artifact report');
  assert.ok(matchesFileReport(windows, `Klaxon Planner_${version}_x64-setup.exe`) &&
    windows.identifier === applicationId && windows.productName === 'Klaxon Planner' &&
    typeof windows.packagedExeSha256 === 'string' && sha256.test(windows.packagedExeSha256),
  'Invalid side-by-side Windows artifact report');
  validateWindowsVersion(windows.fileVersion, version);
  validateWindowsVersion(windows.payloadFileVersion, version);
}

function committedAndroidSettings(sourceRoot, sourceCommit, version) {
  const git = (...args) => execFileSync('git', args, {
    cwd: sourceRoot, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  });
  assert.equal(git('cat-file', '-t', sourceCommit).trim(), 'commit', 'Expected the selected source commit to be a Git commit');
  const config = JSON.parse(git('cat-file', 'blob', `${sourceCommit}:apps/native/src-tauri/tauri.conf.json`));
  assert.equal(config?.version, version, 'Planner version does not match the selected source commit');
  return ownerAndroidSettings(version, config.bundle?.android);
}

function verifyFingerprint(actual, { file, size, sha256: digest }, label) {
  assert.deepEqual(actual, { file, size, sha256: digest }, `${label} does not match its retained pair report`);
}

export async function readReleaseLint(file, expected) {
  const xml = await readFile(file).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Android release lint XML is missing', { cause: error });
    throw error;
  });
  const actual = { file: lintFile, size: xml.length, sha256: createHash('sha256').update(xml).digest('hex') };
  if (expected) verifyFingerprint(actual, expected, 'Android release lint XML');
  execFileSync('python', ['-I', '-B', '-c', checkLintXml], { input: xml, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return { task: lintTask, ...actual };
}

function inspectAndroid(apk, profile, version, { versionCode, minSdkVersion }) {
  execFileSync('python', ['-B', join(repo, 'scripts/unsigned_apk.py'), apk], { windowsHide: true });
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android/Sdk'));
  assert.ok(sdk, 'Set ANDROID_HOME to the local Android SDK');
  const buildTools = join(sdk, 'build-tools', '36.0.0');
  const executable = name => join(buildTools, process.platform === 'win32' ? `${name}.exe` : name);
  const aapt = (...args) => execFileSync(executable('aapt'), args, { encoding: 'utf8', windowsHide: true });
  const identity = checkAndroidIdentity(aapt('dump', 'badging', apk), aapt('dump', 'xmltree', apk, 'AndroidManifest.xml'),
    profile, version, { versionCode, minSdkVersion });
  execFileSync(executable('zipalign'), ['-c', '-P', '16', '4', apk], { windowsHide: true });
  execFileSync('python', ['-B', join(repo, 'apps/native/smoke/check_arm64_apk.py'), '--owner-origin', profile.origin, apk],
    { windowsHide: true });
  return identity;
}

function inspectInstaller(installer, { taskScheme, origin }, expectedPayload, version) {
  const sevenZip = (args, maxBuffer) => execFileSync('7z', args, { maxBuffer, windowsHide: true });
  const listing = sevenZip(['l', '-tNsis', '-ba', '-slt', installer], 8 * 1024 * 1024).toString('utf8');
  const exe = 'klaxon-planner.exe';
  const executables = listing.split(/\r?\n/).filter(line => /^Path = .*\.exe$/i.test(line) && line !== 'Path = uninstall.exe');
  assert.deepEqual(executables, [`Path = ${exe}`], 'Expected exactly one Planner executable in the NSIS archive');
  const packaged = sevenZip(['x', '-tNsis', '-so', installer, exe], 64 * 1024 * 1024);
  // The compiled binary was verified before retention. Recheck the archived PE and bind it to that report.
  const digest = verifyWindowsPayload(packaged, packaged);
  assert.equal(digest, expectedPayload, 'Archived Planner executable does not match the retained pair report');
  for (const marker of [`${applicationId}/owner-session-v1/${origin}`, `${applicationId}/pending-capture-v1/${origin}`,
    `${taskScheme}://task/`, '__KLAXON_NATIVE_OWNER_SESSION__']) {
    assert.ok(packaged.includes(marker), 'Archived executable lacks the side-by-side identity and deployment pin');
  }
  const versionResource = file => sevenZip(['x', '-tPE', '-so', file, '.rsrc/version.txt'], 1024 * 1024);
  // 7-Zip's PE reader requires a seekable file. Use the exact bytes extracted above.
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'klaxon-pe-version-'));
  const payload = join(scratch.path, exe);
  writeFileSync(payload, packaged);
  return { packagedExeSha256: digest, ...verifyWindowsFileVersions(versionResource(installer), versionResource(payload), version) };
}

// Use pair.json retained by the archived build for a trusted local source commit.
export async function verifyPlannerSigningInputs({ sourceCommit, version, origin, pairFile, apkFile, installerFile, sourceRoot = repo }) {
  assert.ok(typeof sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(sourceCommit),
    'Expected the selected full lowercase source commit');
  assert.ok(typeof version === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version),
    'Expected the selected numeric Planner version');
  const profile = androidOwnerPackage(origin, { sideBySide: true });
  const pair = JSON.parse(await readFile(pairFile, 'utf8'));
  checkPairReport(pair, { sourceCommit, version, origin });
  const androidSettings = committedAndroidSettings(sourceRoot, sourceCommit, version);
  assert.equal(pair.android.versionCode, androidSettings.versionCode, 'Android versionCode does not match the selected source commit');
  assert.equal(pair.android.minSdkVersion, androidSettings.minSdkVersion, 'Android minSdkVersion does not match the selected source commit');
  const apk = resolve(apkFile);
  const installer = resolve(installerFile);
  const [android, windows] = await Promise.all([fingerprint(apk), fingerprint(installer)]);
  verifyFingerprint(android, pair.android, 'Unsigned Android APK');
  verifyFingerprint(windows, pair.windows, 'Windows installer');

  const releaseLint = await readReleaseLint(join(dirname(resolve(pairFile)), lintFile), pair.releaseLint);
  const androidIdentity = inspectAndroid(apk, profile, version, androidSettings);
  const windowsIdentity = inspectInstaller(installer, profile, pair.windows.packagedExeSha256, version);
  const [checkedAndroid, checkedWindows] = await Promise.all([fingerprint(apk), fingerprint(installer)]);
  assert.deepEqual(checkedAndroid, android, 'Unsigned Android APK changed during inspection');
  assert.deepEqual(checkedWindows, windows, 'Windows installer changed during inspection');
  return { sourceCommit, version, origin, releaseLint, android: { ...android, ...androidIdentity },
    windows: { ...windows, identifier: applicationId, productName: 'Klaxon Planner', ...windowsIdentity } };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      'source-commit': { type: 'string' }, version: { type: 'string' }, origin: { type: 'string' },
      pair: { type: 'string' }, apk: { type: 'string' }, installer: { type: 'string' }, 'linux-dir': { type: 'string' },
    } });
    assert.ok(values.pair && values.apk && values.installer,
      'Specify the retained --pair, --apk and --installer files');
    assert.ok(values['linux-dir'], 'Specify the retained --linux-dir');
    const approved = await verifyPlannerSigningInputs({
      sourceCommit: values['source-commit'], version: values.version, origin: values.origin,
      pairFile: values.pair, apkFile: values.apk, installerFile: values.installer,
    });
    const linux = await verifyPlannerLinuxInputs(values['linux-dir'], approved);
    console.log(JSON.stringify({ ...approved, linux }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
