// Real SDK tools, a throwaway signing key and an already-built unsigned side-by-side APK.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyProductionApkSignature } from '../../../scripts/release-check.mjs';
import { inspectSignedPlannerPayload } from '../planner-signed-artifacts.mjs';

test('SDK signing preserves the reviewed Planner payload and refuses substitution with a validly signed change', async t => {
  const defaultApk = new URL('../src-tauri/target/android-owner-session/side-by-side/for-offline-proof-v2/klaxon-planner-aarch64-unsigned.apk', import.meta.url);
  const unsigned = resolve(process.env.KLAXON_UNSIGNED_PLANNER_APK || fileURLToPath(defaultApk));
  const folder = await mkdtemp(join(tmpdir(), 'klaxon-synthetic-signer-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.LOCALAPPDATA, 'Android/Sdk');
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: folder, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
  const jdkTool = name => process.env.JAVA_HOME
    ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? name + '.exe' : name) : name;
  run(jdkTool('keytool'), ['-genkeypair', '-keystore', 'fixture.p12', '-storepass', 'fixture-only', '-keypass', 'fixture-only',
    '-alias', 'fixture', '-keyalg', 'RSA', '-validity', '1', '-dname', 'CN=Disposable Klaxon Fixture']);
  const sign = (input, output) => run(jdkTool('java'), ['-jar', join(sdk, 'build-tools/36.0.0/lib/apksigner.jar'), 'sign',
    '--v1-signing-enabled', 'false', '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--v4-signing-enabled', 'false',
    '--ks', 'fixture.p12', '--ks-pass', 'pass:fixture-only', '--out', output, input]);
  const signed = join(folder, 'signed.apk');
  sign(unsigned, signed);
  const verified = inspectSignedPlannerPayload(unsigned, signed);
  assert.match(verified, /^Verifies\s*$/m);
  assert.match(verified, /^Verified using v2 scheme .*: true\s*$/m);
  assert.match(verified, /^Verified using v3 scheme .*: true\s*$/m);
  assert.throws(() => verifyProductionApkSignature(verified), /production identity/);
  const other = join(folder, 'other.apk');
  await copyFile(unsigned, other);
  run('python', ['-c', "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'a') as apk: apk.writestr('assets/synthetic-extra.txt', b'extra')", other]);
  sign(other, signed);
  assert.match(inspectSignedPlannerPayload(other, signed), /^Verifies\s*$/m);
  assert.throws(() => inspectSignedPlannerPayload(unsigned, signed), /entry set changed/);
});
