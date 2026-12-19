import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assetName, verifyProductionApkSignature } from '../../scripts/release-check.mjs';
import { fingerprint } from './inspect-candidate-pair.mjs';
import { plannerLinuxPackages, requirePlannerTag } from './planner-prerelease-check.mjs';
import { verifyPlannerLinuxInputs, verifyPlannerSigningInputs } from './planner-signing-inputs.mjs';

const payloadCheck = fileURLToPath(new URL('./smoke/planner_signed_payload.py', import.meta.url));

// The source pair and its compiled identities are independently checked before this step.
export function inspectSignedPlannerPayload(unsignedFile, signedFile) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android/Sdk'));
  assert.ok(sdk, 'Android SDK required');
  const tools = join(sdk, 'build-tools/36.0.0');
  const windows = process.platform === 'win32';
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', windows ? 'java.exe' : 'java') : 'java';
  const options = { windowsHide: true, encoding: 'utf8' };
  const output = execFileSync(java, ['-jar', join(tools, 'lib/apksigner.jar'), 'verify', '--verbose', '--print-certs', signedFile], options);
  execFileSync(join(tools, windows ? 'zipalign.exe' : 'zipalign'), ['-c', '-P', '16', '4', signedFile], options);
  execFileSync('python', ['-B', payloadCheck, unsignedFile, signedFile], options);
  return output;
}

export function plannerReleaseManifest(approved, tag, windows, signed, signature, linux) {
  const { version, origin, sourceCommit } = approved;
  requirePlannerTag(version, tag);
  assert.equal(windows.file, assetName('windows', version));
  assert.equal(windows.size, approved.windows.size, 'Windows installer length changed');
  assert.equal(windows.sha256, approved.windows.sha256, 'Windows installer changed');
  assert.equal(signed.file, assetName('android', version));
  assert.match(signature, /^Verified using v2 scheme \(APK Signature Scheme v2\): true\s*$/m,
    'Expected an APK Signature Scheme v2 signature for API 26 devices');
  assert.match(signature, /^Verified using v3 scheme \(APK Signature Scheme v3\): true\s*$/m,
    'Expected an APK Signature Scheme v3 signature');
  const certificateSha256 = verifyProductionApkSignature(signature);
  const packages = plannerLinuxPackages(version);
  assert.deepEqual(linux.map(asset => asset.file), packages.map(pkg => pkg.file), 'Expected both verified Linux packages');
  return { schemaVersion: 1, distribution: 'side-by-side', tag, version, origin, commit: sourceCommit,
    releaseLint: approved.releaseLint, assets: [
    { ...approved.windows, ...windows, platform: 'windows' },
    { ...approved.android, ...signed, platform: 'android', unsignedSha256: approved.android.sha256, certificateSha256 },
    ...packages.map(({ platform }, index) => ({ ...linux[index], platform, identifier: 'com.klaxon.planner', arch: 'x86_64' })),
  ] };
}

export async function stagePlannerLinuxPackages(linuxDir, folder, approved) {
  const linux = await verifyPlannerLinuxInputs(linuxDir, approved);
  for (const asset of linux) {
    const staged = join(folder, asset.file);
    await copyFile(join(linuxDir, asset.file), staged, constants.COPYFILE_EXCL);
    assert.deepEqual(await fingerprint(staged), asset, 'Linux package changed during staging');
  }
  return linux;
}

export async function stagePlannerArtifacts({ sourceCommit, version, tag, origin, pairFile, apkFile, installerFile, signedFile, linuxDir, outputDir }) {
  requirePlannerTag(version, tag);
  const approved = await verifyPlannerSigningInputs({ sourceCommit, version, origin, pairFile, apkFile, installerFile });
  const folder = resolve(outputDir);
  await mkdir(folder);
  const installer = join(folder, assetName('windows', version));
  const apk = join(folder, assetName('android', version));
  const manifest = join(folder, 'release-manifest.json');
  try {
    await copyFile(installerFile, installer, constants.COPYFILE_EXCL);
    await copyFile(signedFile, apk, constants.COPYFILE_EXCL);
    const [installerInfo, signedInfo] = await Promise.all([fingerprint(installer), fingerprint(apk)]);
    const signature = inspectSignedPlannerPayload(apkFile, apk);
    const linux = await stagePlannerLinuxPackages(linuxDir, folder, approved);
    const release = plannerReleaseManifest(approved, tag, installerInfo, signedInfo, signature, linux);
    const [finalUnsigned, finalSigned, finalInstaller] = await Promise.all([fingerprint(apkFile), fingerprint(apk), fingerprint(installer)]);
    assert.equal(finalUnsigned.sha256, approved.android.sha256, 'Unsigned APK changed during payload comparison');
    assert.deepEqual(finalSigned, signedInfo, 'Signed APK changed during inspection');
    assert.deepEqual(finalInstaller, installerInfo, 'Installer changed during staging');
    await writeFile(manifest, JSON.stringify(release, null, 2) + '\n', { flag: 'wx' });
    return { sourceCommit, version, tag, origin, verifiedAssets: [installerInfo, signedInfo, ...linux, await fingerprint(manifest)] };
  } catch (error) {
    for (const path of [manifest, apk, installer, ...plannerLinuxPackages(version).map(pkg => join(folder, pkg.file))]) {
      await unlink(path).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
    }
    await rmdir(folder);
    throw error;
  }
}

if (import.meta.main) {
  try {
    const names = ['source-commit', 'version', 'tag', 'origin', 'pair', 'apk', 'installer', 'signed-apk', 'linux-dir', 'output-dir'];
    const { values } = parseArgs({ options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
    for (const name of names) assert.ok(values[name], 'Missing --' + name);
    console.log(JSON.stringify(await stagePlannerArtifacts({
      sourceCommit: values['source-commit'], tag: values.tag, version: values.version, origin: values.origin,
      pairFile: values.pair, apkFile: values.apk, installerFile: values.installer, signedFile: values['signed-apk'],
      linuxDir: values['linux-dir'], outputDir: values['output-dir'],
    }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
