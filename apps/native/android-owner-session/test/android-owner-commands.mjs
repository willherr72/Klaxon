import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { recipient, verifyNoteDelivery, withNoteReceiver } from '../../smoke/android-note-receiver.mjs';

const probeId = 'dev.klaxon.ownersessiontest';

async function instrument(adb, appId, component, extras = '') {
  const dir = '/data/local/tmp/klaxon-owner-command-check';
  adb('shell', 'mkdir', dir);
  let finished = false;
  try {
    const job = `am instrument -w -r ${extras} ${probeId}/.${component} >${dir}/result 2>&1; echo $? >${dir}/pending; mv ${dir}/pending ${dir}/status`;
    adb('shell', `nohup sh -c '${job}' </dev/null >/dev/null 2>&1 &`);
    const deadline = Date.now() + 120_000;
    do {
      if (adb('shell', 'ls', '-1', dir).split(/\r?\n/).includes('status')) {
        finished = true;
        assert.equal(adb('shell', 'cat', dir + '/status'), '0');
        const output = adb('shell', 'cat', dir + '/result');
        if (output.includes('Process crashed.')) {
          const crashes = adb('logcat', '-b', 'crash', '-d', '-t', '80');
          assert.fail('Owner instrumentation process crashed on the synthetic fixture.\n' + crashes);
        }
        assert.match(output, /^INSTRUMENTATION_CODE: -1\s*$/m);
        return output;
      }
      await delay(300);
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for ' + component);
  } finally {
    if (!finished) adb('shell', 'am', 'force-stop', appId);
    adb('shell', 'rm', '-f', dir + '/result', dir + '/status', dir + '/pending');
    adb('shell', 'rmdir', dir);
  }
}

// The release APK is unchanged. The companion compiles the shared store sources to
// exercise its public Java boundary with synthetic owners inside the target's UID.
async function withOwnerCommandDriver({root, sdk, jdk, adb, appId}, verify) {
  assert.equal(appId, 'dev.klaxon.v2.ownercandidate.doffline_proof_v2');
  const work = join(root, 'owner-command-driver');
  const classes = join(work, 'classes');
  await mkdir(classes, {recursive: true});
  const sdkTools = join(sdk, 'build-tools/36.0.0');
  const android = join(sdk, 'platforms/android-36/android.jar');
  const java = name => join(jdk, 'bin', name + '.exe');
  const run = (program, ...args) => execFileSync(program, args, {cwd: work, windowsHide: true});
  const source = name => fileURLToPath(new URL(name, import.meta.url));
  run(java('javac'), '--release', '17', '-encoding', 'UTF-8', '-cp', android, '-d', classes,
    source('./OwnerWebViewProbe.java'), source('./OwnerCommands.java'), source('./OwnerCaptureStore.java'), source('./OwnerNoteCommands.java'),
    source('../../android-development/ProtectedCapture.java'),
    source('../../../../spikes/p0/native/android-session/src/main/java/dev/klaxon/p0session/KeystoreSessionStore.java'));
  run(java('jar'), 'cf', 'driver.jar', '-C', classes, '.');
  run(java('java'), '-cp', join(sdkTools, 'lib/d8.jar'), 'com.android.tools.r8.D8',
    '--min-api', '36', '--lib', android, '--output', work, 'driver.jar');
  await writeFile(join(work, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${probeId}">
    <uses-sdk android:minSdkVersion="36" android:targetSdkVersion="36"/>
    <application android:testOnly="true"/>
    <instrumentation android:name=".OwnerCommands" android:targetPackage="${appId}"/>
    <instrumentation android:name=".OwnerNoteCommands" android:targetPackage="${appId}"/>
    <instrumentation android:name=".OwnerCaptureStore" android:targetPackage="${appId}"/>
  </manifest>`);
  run(join(sdkTools, 'aapt2.exe'), 'link', '-I', android, '--manifest', 'AndroidManifest.xml', '-o', 'driver.apk');
  run(java('jar'), 'uf', 'driver.apk', 'classes.dex');
  run(join(sdkTools, 'zipalign.exe'), '-f', '4', 'driver.apk', 'aligned.apk');
  run(java('java'), '-jar', join(sdkTools, 'lib/apksigner.jar'), 'sign', '--ks', join(root, 'smoke.p12'),
    '--ks-key-alias', 'smoke', '--ks-pass', 'pass:fixture-only', '--out', 'test.apk', 'aligned.apk');

  const installed = () => adb('shell', 'pm', 'list', 'packages', '-u', '--user', '0', probeId);
  assert.equal(installed(), '', 'The disposable AVD must have no previous owner command driver');
  try {
    assert.match(adb('install', '-t', join(work, 'test.apk')), /Success/);
    return await verify();
  } finally {
    if (installed() === 'package:' + probeId) assert.equal(adb('uninstall', probeId), 'Success');
    assert.equal(installed(), '');
  }
}

export async function checkAndroidOwnerCommands(fixture) {
  const { adb, appId } = fixture;
  return withOwnerCommandDriver(fixture, async () => {
    const seeded = await instrument(adb, appId, 'OwnerCaptureStore', '-e phase seed');
    assert.match(seeded, /^INSTRUMENTATION_RESULT: captureStore=seed\s*$/m);
    const digest = /^INSTRUMENTATION_RESULT: sealedDigest=([a-f0-9]{64})\s*$/m.exec(seeded)?.[1];
    const firstPid = /^INSTRUMENTATION_RESULT: targetPid=(\d+)\s*$/m.exec(seeded)?.[1];
    assert.ok(digest && firstPid);
    adb('shell', 'am', 'force-stop', appId);
    const commands = await instrument(adb, appId, 'OwnerCommands');
    assert.match(commands, /^INSTRUMENTATION_RESULT: ownerCommands=verified-session-capture-and-intents\s*$/m);
    const rendererPid = /^INSTRUMENTATION_RESULT: targetPid=(\d+)\s*$/m.exec(commands)?.[1];
    adb('shell', 'am', 'force-stop', appId);
    const resumed = await instrument(adb, appId, 'OwnerCaptureStore', '-e phase resume -e digest ' + digest);
    assert.match(resumed, /^INSTRUMENTATION_RESULT: captureStore=resume\s*$/m);
    const secondPid = /^INSTRUMENTATION_RESULT: targetPid=(\d+)\s*$/m.exec(resumed)?.[1];
    assert.ok(rendererPid && secondPid);
    assert.equal(new Set([firstPid, rendererPid, secondPid]).size, 3, 'Expected distinct target processes');
    return {firstPid, rendererPid, secondPid};
  });
}

export async function checkOwnerNoteHandoff(fixture) {
  const { root, sdk, jdk, adb, appId } = fixture;
  return withOwnerCommandDriver(fixture, async () => {
    assert.equal(adb('shell', 'pm', 'list', 'packages', '-u', '--user', '0', recipient), '');
    const absent = await instrument(adb, appId, 'OwnerNoteCommands', '-e receiver absent');
    assert.match(absent, /^INSTRUMENTATION_RESULT: ownerNote=absent\s*$/m);
    adb('shell', 'am', 'force-stop', appId);
    await withNoteReceiver(root, sdk, jdk, adb, async () => {
      const opened = await instrument(adb, appId, 'OwnerNoteCommands', '-e receiver installed');
      assert.match(opened, /^INSTRUMENTATION_RESULT: ownerNote=installed\s*$/m);
      await verifyNoteDelivery(adb, 'Device Démo', 'Plans/Café #50%.md');
    });
  });
}
