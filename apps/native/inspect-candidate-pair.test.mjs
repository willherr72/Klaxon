import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { androidOwnerPackage } from './package-android-planner.mjs';
import { checkAndroidIdentity, inspectPair } from './inspect-candidate-pair.mjs';

const profile = androidOwnerPackage('https://offline-proof-v2.convex.cloud');
const badging = [
  "package: name='" + profile.applicationId + "' versionCode='1000' versionName='0.1.0'",
  "sdkVersion:'26'", "targetSdkVersion:'36'", "application-label:'Klaxon Planner Candidate'",
  "launchable-activity: name='dev.klaxon.v2.ownercandidate.MainActivity'  label='Klaxon Planner Candidate' icon=''",
  "native-code: 'arm64-v8a'",
].join('\n');
const manifest = [
  '  E: manifest (line=1)',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.INTERNET"',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.ACCESS_NETWORK_STATE"',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.POST_NOTIFICATIONS"',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.RECEIVE_BOOT_COMPLETED"',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.SCHEDULE_EXACT_ALARM"',
  '      A: android:maxSdkVersion(0x01010271)=(type 0x10)0x20',
  '    E: uses-permission (line=3)',
  '      A: android:name(0x01010003)="android.permission.USE_EXACT_ALARM"',
  '    E: application (line=4)',
  '      A: android:allowBackup(0x01010280)=(type 0x12)0x0',
  '      A: android:usesCleartextTraffic(0x010104ec)=(type 0x12)0x0',
  '      E: activity (line=8)',
  '        A: android:name(0x01010003)="dev.klaxon.v2.ownercandidate.MainActivity"',
  '        A: android:exported(0x01010010)=(type 0x12)0xffffffff',
  '        E: intent-filter (line=7)',
  '          E: action (line=7)',
  '            A: android:name(0x01010003)="android.intent.action.MAIN"',
  '          E: category (line=7)',
  '            A: android:name(0x01010003)="android.intent.category.LAUNCHER"',
  '        E: intent-filter (line=9)',
  '          E: action (line=10)',
  '            A: android:name(0x01010003)="android.intent.action.VIEW"',
  '          E: category (line=11)',
  '            A: android:name(0x01010003)="android.intent.category.DEFAULT"',
  '          E: category (line=12)',
  '            A: android:name(0x01010003)="android.intent.category.BROWSABLE"',
  '          E: data (line=13)',
  '            A: android:scheme(0x01010027)="' + profile.taskScheme + '"',
  '            A: android:host(0x01010028)="task"',
  '            A: android:pathPrefix(0x0101002b)="/"',
  '      E: activity (line=15)',
  '        A: android:name(0x01010003)="dev.klaxon.v2.ownercandidate.ShareActivity"',
  '        A: android:exported(0x01010010)=(type 0x12)0xffffffff',
  '        E: intent-filter (line=16)',
  '          E: action (line=17)',
  '            A: android:name(0x01010003)="android.intent.action.SEND"',
  '          E: category (line=18)',
  '            A: android:name(0x01010003)="android.intent.category.DEFAULT"',
  '          E: data (line=19)',
  '            A: android:mimeType(0x01010026)="text/plain"',
  '      E: receiver (line=21)',
  '        A: android:name(0x01010003)="dev.klaxon.v2.alerts.AlertReceiver"',
  '        A: android:exported(0x01010010)=(type 0x12)0x0',
  '        E: intent-filter (line=22)',
  '          E: action (line=23)',
  '            A: android:name(0x01010003)="android.intent.action.BOOT_COMPLETED"',
  '          E: action (line=24)',
  '            A: android:name(0x01010003)="android.intent.action.MY_PACKAGE_REPLACED"',
  '          E: action (line=25)',
  '            A: android:name(0x01010003)="android.intent.action.TIME_SET"',
].join('\n');

test('reminder alerts need exact alarms through Android 12L only, and never a full-screen intent', () => {
  const limit = '\n      A: android:maxSdkVersion(0x01010271)=(type 0x10)0x20';
  const exact = '    E: uses-permission (line=3)\n      A: android:name(0x01010003)="android.permission.SCHEDULE_EXACT_ALARM"' + limit;
  assert.ok(manifest.includes(exact));
  for (const changed of [manifest.replace(exact + '\n', ''), manifest.replace(limit, ''),
    manifest.replace(limit, limit.replace('0x20', '0x21')), manifest.replace(exact, exact + '\n' + exact)]) {
    assert.throws(() => checkAndroidIdentity(badging, changed, profile, '0.1.0'), /SCHEDULE_EXACT_ALARM through Android 12L only/);
  }
  assert.throws(() => checkAndroidIdentity(badging, manifest.replace('    E: application (line=4)',
    '    E: uses-permission (line=3)\n      A: android:name(0x01010003)="android.permission.USE_FULL_SCREEN_INTENT"\n    E: application (line=4)'),
    profile, '0.1.0'), /USE_FULL_SCREEN_INTENT/);
});

test('one alert receiver, closed to other apps, is started after a restart, an update and a clock change', () => {
  const receiver = manifest.slice(manifest.indexOf('      E: receiver (line=21)'));
  for (const [changed, message] of [
    [manifest.replace(receiver, ''), /one reminder alert receiver/],
    [manifest + '\n' + receiver, /one reminder alert receiver/],
    [manifest.replace('dev.klaxon.v2.alerts.AlertReceiver', 'dev.klaxon.v2.alerts.Other'), /one reminder alert receiver/],
    [manifest.replace(receiver, receiver.replace('(type 0x12)0x0', '(type 0x12)0xffffffff')), /closed to other apps/],
    [manifest.replace(receiver, receiver.replace('        A: android:exported(0x01010010)=(type 0x12)0x0\n', '')), /closed to other apps/],
    [manifest.replace(receiver, receiver.replace('=(type 0x12)0x0\n', '=(type 0x12)0x0\n        A: android:enabled(0x0101000e)=(type 0x12)0x0\n')),
      /receiver enabled/],
    [manifest.replace('android.intent.action.BOOT_COMPLETED', 'android.intent.action.LOCKED_BOOT_COMPLETED'), /after a restart/],
    [manifest.replace('          E: action (line=25)\n            A: android:name(0x01010003)="android.intent.action.TIME_SET"', ''), /after a restart/],
    [manifest + '\n          E: action (line=26)\n            A: android:name(0x01010003)="android.intent.action.USER_PRESENT"', /after a restart/],
  ]) {
    assert.throws(() => checkAndroidIdentity(badging, changed, profile, '0.1.0'), message);
  }
});

for (const permission of ['INTERNET', 'ACCESS_NETWORK_STATE', 'POST_NOTIFICATIONS', 'RECEIVE_BOOT_COMPLETED', 'USE_EXACT_ALARM']) {
  test(`the packaged planner requests ${permission} throughout its supported Android range`, () => {
    const declaration = '    E: uses-permission (line=3)\n' +
      `      A: android:name(0x01010003)="android.permission.${permission}"`;
    for (const replacement of [
      '',
      declaration + '\n      A: android:maxSdkVersion(0x01010271)=(type 0x10)0x1e',
      declaration + '\n      A: android:requiredFeature(0x01010554)="android.hardware.telephony"',
      declaration.replace('E: uses-permission ', 'E: permission '),
    ]) assert.throws(() => checkAndroidIdentity(badging, manifest.replace(declaration, replacement),
      profile, '0.1.0'), new RegExp(permission));
    assert.doesNotThrow(() => checkAndroidIdentity(badging, manifest.replace(declaration,
      declaration.replace('E: uses-permission ', 'E: uses-permission-sdk-23 ')), profile, '0.1.0'));
  });
}

test('application-wide backup and transport settings must appear on the application', () => {
  for (const field of ['allowBackup', 'usesCleartextTraffic']) {
    const line = manifest.split('\n').find(row => row.includes('A: android:' + field + '('));
    const misplaced = manifest.replace(line + '\n', '').replace('      E: activity (line=8)',
      '      E: activity (line=8)\n  ' + line);
    assert.throws(() => checkAndroidIdentity(badging, misplaced, profile, '0.1.0'),
      /application backups disabled|cleartext traffic disabled/);
  }
});

test('the arm64 candidate must match the selected Windows version and deployment', () => {
  assert.equal(checkAndroidIdentity(badging, manifest, profile, '0.1.0').versionCode, 1000);
  for (const changed of [
    badging.replace(profile.applicationId, 'com.klaxon.app'),
    badging.replace('offline_proof_v2', 'other_deployment'), badging.replace('0.1.0', '0.1.1'),
    badging.replace('1000', '1001'), badging.replace("'arm64-v8a'", "'x86_64' 'arm64-v8a'"),
    badging.replace('Klaxon Planner Candidate', 'Klaxon v2 Android Development'),
  ]) assert.throws(() => checkAndroidIdentity(changed, manifest, profile, '0.1.0'));
});

test('side-by-side inspection requires the separate package, label and deployment scheme together', () => {
  const stable = { ...profile, applicationId: 'com.klaxon.planner', taskScheme: 'klaxon-planner-offline-proof-v2' };
  const stableBadging = badging.replace(profile.applicationId, stable.applicationId).replaceAll('Klaxon Planner Candidate', 'Klaxon Planner');
  const permission = '    E: uses-permission (line=3)\n      A: android:name(0x01010003)="android.permission.REQUEST_INSTALL_PACKAGES"';
  const provider = [
    '      E: provider (line=26)',
    '        A: android:name(0x01010003)="androidx.core.content.FileProvider"',
    '        A: android:exported(0x01010010)=(type 0x12)0x0',
    '        A: android:authorities(0x01010018)="com.klaxon.planner.fileprovider"',
    '        A: android:grantUriPermissions(0x0101001b)=(type 0x12)0xffffffff',
    '        E: meta-data (line=27)',
    '          A: android:name(0x01010003)="android.support.FILE_PROVIDER_PATHS"',
    '          A: android:resource(0x01010025)=@0x7f120000',
  ].join('\n');
  const withInstall = manifest.replace('    E: application', permission + '\n    E: application');
  assert.throws(() => checkAndroidIdentity(badging, withInstall, profile, '0.1.0'), /REQUEST_INSTALL_PACKAGES/);
  const stableManifest = withInstall.replaceAll(profile.taskScheme, stable.taskScheme) + '\n' + provider;
  assert.equal(checkAndroidIdentity(stableBadging, stableManifest, stable, '0.1.0').applicationId, stable.applicationId);
  for (const changed of [stableManifest.replace(permission, ''),
    stableManifest.replace(permission, permission + '\n      A: android:maxSdkVersion(0x01010271)=(type 0x10)0x20'),
    stableManifest.replace(provider, ''), stableManifest.replace('com.klaxon.planner.fileprovider', 'com.klaxon.app.fileprovider'),
    stableManifest.replace(provider, provider.replace(')0x0', ')0xffffffff')),
    stableManifest.replace(provider, provider.replace(')0xffffffff', ')0x0'))]) {
    assert.throws(() => checkAndroidIdentity(stableBadging, changed, stable, '0.1.0'), /REQUEST_INSTALL_PACKAGES|FileProvider/);
  }
  for (const wrong of [badging, stableBadging.replace('com.klaxon.planner', 'com.klaxon.app'),
    stableBadging.replace("application-label:'Klaxon Planner'", "application-label:'Klaxon Planner Candidate'")]) {
    assert.throws(() => checkAndroidIdentity(wrong, stableManifest, stable, '0.1.0'));
  }
  assert.throws(() => checkAndroidIdentity(stableBadging, withInstall + '\n' + provider, stable, '0.1.0'), /scheme/);
});

test('the phone launcher must open the named planner with its own label', () => {
  for (const changed of [
    badging.replace('launchable-activity:', 'leanback-launchable-activity:'),
    badging.replace("MainActivity'  label='Klaxon Planner Candidate'", "ShareActivity'  label='Klaxon Planner Candidate'"),
    badging.replace("  label='Klaxon Planner Candidate'", "  label='Klaxon'"),
  ]) assert.throws(() => checkAndroidIdentity(changed, manifest, profile, '0.1.0'));
  for (const changed of [
    manifest.replace('android.intent.category.LAUNCHER', 'android.intent.category.LEANBACK_LAUNCHER'),
    manifest.replace('android.intent.action.MAIN', 'android.intent.action.VIEW'),
    manifest.replace('          E: category (line=7)', '        E: intent-filter (line=7)\n          E: category (line=7)'),
  ]) assert.throws(() => checkAndroidIdentity(badging, changed, profile, '0.1.0'));
});

test('the expected task scheme and release manifest settings must survive packaging', () => {
  const splitData = manifest.replace('            A: android:host', '          E: data (line=14)\n            A: android:host');
  assert.equal(checkAndroidIdentity(badging, splitData, profile, '0.1.0').applicationId, profile.applicationId);
  for (const changed of [manifest.replaceAll(profile.taskScheme, 'klaxon-dev'),
    manifest + '\nA: android:scheme(0x01010027)="klaxon-dev"',
    manifest.replace('0x0\n', '0xffffffff\n'),
    manifest.replace('      E: activity', '      A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff\n      E: activity'),
    manifest.replace('      E: activity', '      A: android:testOnly(0x01010272)=@0x7f030001\n      E: activity')]) {
    assert.throws(() => checkAndroidIdentity(badging, changed, profile, '0.1.0'));
  }
});

test('the candidate must contain the configured Android upgrade code and minimum SDK', () => {
  const configured = badging.replace("versionCode='1000'", "versionCode='47001'").replace("sdkVersion:'26'", "sdkVersion:'28'");
  for (const settings of [{ versionCode: 47001, minSdkVersion: 28 }, { 'version-code': 47001, 'min-sdk-version': 28 }]) {
    const accepted = checkAndroidIdentity(configured, manifest, profile, '0.1.0', settings);
    assert.equal(accepted.versionCode, 47001);
    assert.throws(() => checkAndroidIdentity(badging, manifest, profile, '0.1.0', settings));
    assert.throws(() => checkAndroidIdentity(configured.replace("sdkVersion:'28'", "sdkVersion:'26'"),
      manifest, profile, '0.1.0', settings));
  }
});

for (const [label, before, after] of [
  ['task activity', '.MainActivity"', '.OtherActivity"'],
  ['exported activity', '(type 0x12)0xffffffff', '(type 0x12)0x0'],
  ['task host', '="task"', '="project"'],
  ['task path', '="/"', '="/archive/"'],
  ['task link requiring a MIME type', '="task"', '="task"\n            A: android:mimeType(0x01010026)="text/plain"'],
  ['browser category', '.BROWSABLE"', '.DEFAULT"'],
  ['split task filter', '          E: data (line=13)', '        E: intent-filter (line=12)\n          E: data (line=13)'],
  ['share activity', '.ShareActivity"', '.OtherActivity"'],
  ['share action', '.SEND"', '.SEND_MULTIPLE"'],
  ['share type', '="text/plain"', '="image/png"'],
  ['disabled share receiver', '.ShareActivity"', '.ShareActivity"\n        A: android:enabled(0x0101000e)=(type 0x12)0x0'],
]) test('rejects a misregistered Android entry point: ' + label, () => {
  const changed = manifest.replace(before, after);
  assert.notEqual(changed, manifest);
  assert.throws(() => checkAndroidIdentity(badging, changed, profile, '0.1.0'));
});

test('candidate inspection rejects native manifest drift before reading either build product', async t => {
  const root = await mkdtemp(join(tmpdir(), 'klaxon-candidate-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, 'apps/native');
  await mkdir(join(native, 'src-tauri'), { recursive: true });
  const files = {
    'package.json': '{"version":"2.1.0"}',
    'package-lock.json': '{"version":"2.1.0","packages":{"":{"version":"2.1.0"}}}',
    'src-tauri/Cargo.toml': '[package]\nname = "klaxon-v2"\nversion = "2.1.0"\n',
    'src-tauri/Cargo.lock': '[[package]]\nname = "klaxon-v2"\nversion = "2.1.0"\n',
    'src-tauri/tauri.conf.json': '{"version":"2.1.0"}',
  };
  for (const [name, contents] of Object.entries(files)) await writeFile(join(native, name), contents);
  for (const name of ['package-lock.json', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json']) {
    await writeFile(join(native, name), files[name].replace('2.1.0', '2.0.0'));
    await assert.rejects(inspectPair(root, profile.origin), /version 2\.0\.0 does not match 2\.1\.0/);
    await writeFile(join(native, name), files[name]);
  }
});
