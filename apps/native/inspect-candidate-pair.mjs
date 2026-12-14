import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkAndroidReleaseFlags, windowsFileVersion } from '../../scripts/release-check.mjs';
import { checkVersions } from '../../scripts/verify.mjs';
import { alertRearmActions, androidOwnerPackage, ownerAndroidSettings } from './package-android-planner.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

// aapt indents child elements and emits each element's attributes before its children.
function manifestElements(dump) {
  const root = { children: [] };
  const stack = [{ indent: -1, node: root }];
  for (const line of dump.split(/\r?\n/)) {
    const element = /^( *)E: ([\w-]+) \(line=\d+\)/.exec(line);
    if (element) {
      const indent = element[1].length;
      while (stack.at(-1).indent >= indent) stack.pop();
      const node = { tag: element[2], attributes: {}, children: [] };
      stack.at(-1).node.children.push(node);
      stack.push({ indent, node });
      continue;
    }
    const attribute = /^\s*A: android:(\w+)\(\w+\)=(?:"([^"]*)"|(.+))/.exec(line);
    if (attribute) stack.at(-1).node.attributes[attribute[1]] = attribute[2] ?? attribute[3];
  }
  return root.children.find(node => node.tag === 'manifest');
}

function checkIntentRegistration(application, activityName, action, categories, data) {
  const activity = application?.children.find(node => node.tag === 'activity' &&
    node.attributes.name === 'dev.klaxon.v2.ownercandidate.' + activityName);
  assert.equal(activity?.attributes.exported, '(type 0x12)0xffffffff', 'Expected exported ' + activityName);
  for (const node of [application, activity]) {
    if (node.attributes.enabled !== undefined) assert.equal(node.attributes.enabled, '(type 0x12)0xffffffff',
      'Expected enabled ' + node.tag + ' for ' + activityName);
  }
  assert.ok(activity.children.some(filter => {
    if (filter.tag !== 'intent-filter') return false;
    const hasName = (tag, name) => filter.children.some(node => node.tag === tag && node.attributes.name === name);
    // Android combines the data declarations in a single filter.
    const fields = filter.children.filter(node => node.tag === 'data').flatMap(node => Object.entries(node.attributes));
    return hasName('action', 'android.intent.action.' + action) &&
      categories.every(name => hasName('category', 'android.intent.category.' + name)) &&
      fields.every(([key, value]) => data[key] === value) &&
      Object.keys(data).every(key => fields.some(([name]) => name === key));
  }), 'Missing ' + action + ' intent filter on ' + activityName);
}

// The alarm, the notification buttons and Android's own restart broadcasts reach one receiver that no other app can call.
function checkAlertReceiver(application) {
  const receivers = application.children.filter(node => node.tag === 'receiver' &&
    node.attributes.name === 'dev.klaxon.v2.alerts.AlertReceiver');
  assert.equal(receivers.length, 1, 'Expected one reminder alert receiver');
  const [receiver] = receivers;
  assert.equal(receiver.attributes.exported, '(type 0x12)0x0', 'Expected the reminder alert receiver closed to other apps');
  if (receiver.attributes.enabled !== undefined) assert.equal(receiver.attributes.enabled, '(type 0x12)0xffffffff',
    'Expected the reminder alert receiver enabled');
  const actions = receiver.children.filter(node => node.tag === 'intent-filter').flatMap(filter =>
    filter.children.filter(node => node.tag === 'action').map(node => node.attributes.name));
  assert.deepEqual(actions.sort(), alertRearmActions.map(action => 'android.intent.action.' + action).sort(),
    'Expected the reminder alert receiver to be started after a restart, an update and a clock change');
}

export function checkAndroidIdentity(badging, manifest, profile, version, androidSettings) {
  assert.match(version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
  const { versionCode, minSdkVersion } = ownerAndroidSettings(version, androidSettings);
  const line = /^package: (.+)$/m.exec(badging)?.[1];
  const fields = Object.fromEntries(Array.from((line ?? '').matchAll(/(\w+)='([^']*)'/g), match => match.slice(1)));
  assert.equal(fields.name, profile.applicationId, 'Android candidate application ID mismatch');
  assert.equal(fields.versionName, version, 'Candidate versions differ');
  assert.equal(fields.versionCode, String(versionCode), 'Candidate Android version code mismatch');
  assert.match(badging, /^native-code: 'arm64-v8a'\s*$/m);
  const label = profile.applicationId === 'com.klaxon.planner' ? 'Klaxon Planner' : 'Klaxon Planner Candidate';
  assert.equal(/^application-label:'([^']+)'\s*$/m.exec(badging)?.[1], label, 'Android launcher label mismatch');
  const launcher = /^launchable-activity: name='([^']+)'[ \t]+label='([^']*)'/m.exec(badging);
  assert.equal(launcher?.[1], 'dev.klaxon.v2.ownercandidate.MainActivity', 'Android phone launcher activity mismatch');
  assert.equal(launcher[2], label, 'Android phone launcher activity label mismatch');
  assert.equal(/^sdkVersion:'(\d+)'\s*$/m.exec(badging)?.[1], String(minSdkVersion), 'Candidate minimum Android SDK mismatch');
  const root = manifestElements(manifest);
  // All supported devices run at least API 26, so SDK-23 requests apply too.
  const requests = root?.children.filter(({ tag }) => ['uses-permission', 'uses-permission-sdk-23', 'uses-permission-sdk-m'].includes(tag)) ?? [];
  // Reminder alerts notify, ring at the exact minute and are armed again after a restart.
  for (const permission of ['INTERNET', 'ACCESS_NETWORK_STATE', 'POST_NOTIFICATIONS', 'RECEIVE_BOOT_COMPLETED', 'USE_EXACT_ALARM']) {
    const available = requests.some(({ attributes }) =>
      attributes.name === 'android.permission.' + permission && attributes.maxSdkVersion === undefined &&
      attributes.requiredFeature === undefined && attributes.requiredNotFeature === undefined);
    assert.ok(available, `Planner must request android.permission.${permission} on all supported devices`);
  }
  // Android 13 and later grant exact alarms with the app. Before that the owner grants them, through Android 12L (API 32).
  const exact = requests.filter(({ attributes }) => attributes.name === 'android.permission.SCHEDULE_EXACT_ALARM');
  assert.ok(exact.length === 1 && exact[0].attributes.maxSdkVersion === '(type 0x10)0x20',
    'Planner must request android.permission.SCHEDULE_EXACT_ALARM through Android 12L only');
  // A reminder is a notification. Nothing of it is shown over the lock screen by an activity of its own.
  assert.ok(!requests.some(({ attributes }) => attributes.name === 'android.permission.USE_FULL_SCREEN_INTENT'),
    'Planner must not request android.permission.USE_FULL_SCREEN_INTENT');
  const application = root.children.find(node => node.tag === 'application');
  assert.equal(application?.attributes.allowBackup, '(type 0x12)0x0', 'Expected Android application backups disabled');
  assert.equal(application.attributes.usesCleartextTraffic, '(type 0x12)0x0', 'Expected Android cleartext traffic disabled');
  const installs = requests.filter(node => node.attributes.name === 'android.permission.REQUEST_INSTALL_PACKAGES');
  if (profile.applicationId === 'com.klaxon.planner') {
    assert.equal(installs.length, 1, 'Expected one REQUEST_INSTALL_PACKAGES permission');
    const { maxSdkVersion, requiredFeature, requiredNotFeature } = installs[0].attributes;
    assert.ok([maxSdkVersion, requiredFeature, requiredNotFeature].every(value => value === undefined),
      'Expected REQUEST_INSTALL_PACKAGES on all supported devices');
    const provider = application.children.find(node => node.tag === 'provider' &&
      node.attributes.authorities === 'com.klaxon.planner.fileprovider');
    assert.ok(provider?.attributes.name === 'androidx.core.content.FileProvider' &&
      provider.attributes.exported === '(type 0x12)0x0' && provider.attributes.grantUriPermissions === '(type 0x12)0xffffffff' &&
      provider.children.some(node => node.tag === 'meta-data' && node.attributes.name === 'android.support.FILE_PROVIDER_PATHS' &&
        node.attributes.resource), 'Expected a private Planner FileProvider with URI grants');
  } else {
    assert.equal(installs.length, 0, 'Candidates must not request REQUEST_INSTALL_PACKAGES');
  }
  checkAndroidReleaseFlags(manifest);
  const schemes = Array.from(manifest.matchAll(/android:scheme\(\w+\)="([^"]+)"/g), match => match[1]);
  assert.deepEqual(schemes, [profile.taskScheme], 'Candidate task scheme mismatch');
  checkIntentRegistration(application, 'MainActivity', 'MAIN', ['LAUNCHER'], {});
  checkIntentRegistration(application, 'MainActivity', 'VIEW', ['DEFAULT', 'BROWSABLE'],
    { scheme: profile.taskScheme, host: 'task', pathPrefix: '/' });
  checkIntentRegistration(application, 'ShareActivity', 'SEND', ['DEFAULT'], { mimeType: 'text/plain' });
  checkAlertReceiver(application);
  return { applicationId: fields.name, versionCode, minSdkVersion, abi: 'arm64-v8a' };
}

export async function fingerprint(file) {
  const bytes = await readFile(file);
  return { file: basename(file), size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function run(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', windowsHide: true });
}

// Inspect existing build products. Only the fresh archived-build runner can establish a source commit.
export async function inspectPair(root, origin, { androidOnly = false, sideBySide = false } = {}) {
  const rust = join(root, 'apps/native/src-tauri');
  const version = await checkVersions(join(root, 'apps/native'), undefined, 'klaxon-v2');
  const config = JSON.parse(await readFile(join(rust, 'tauri.conf.json'), 'utf8'));
  const profile = androidOwnerPackage(origin, { sideBySide });
  if (sideBySide) assert.equal(profile.applicationId, 'com.klaxon.planner');
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(process.env.LOCALAPPDATA, 'Android/Sdk');
  const buildTools = join(sdk, 'build-tools/36.0.0');
  const apk = join(rust, 'target/android-owner-session', profile.directory, 'klaxon-planner-aarch64-unsigned.apk');
  const android = await fingerprint(apk);
  const aapt = (...args) => run(join(buildTools, 'aapt.exe'), args);
  const identity = checkAndroidIdentity(aapt('dump', 'badging', apk), aapt('dump', 'xmltree', apk, 'AndroidManifest.xml'),
    profile, version, config.bundle?.android);
  run('python', ['-B', join(repo, 'scripts/unsigned_apk.py'), apk]);
  run(join(buildTools, 'zipalign.exe'), ['-c', '-P', '16', '4', apk]);
  run('python', ['-B', join(repo, 'apps/native/smoke/check_arm64_apk.py'), '--owner-origin', profile.origin, apk]);
  const result = { kind: androidOnly ? 'klaxon-android-owner-candidate' : 'klaxon-owner-candidate-pair',
    origin, version, android: { ...android, ...identity } };
  if (sideBySide) result.distribution = 'side-by-side';
  if (!androidOnly) {
    const nsis = JSON.parse(run('python', ['-B', join(repo, 'apps/native/smoke/windows-development-installer.py'),
      '--rust-dir', rust, '--owner-origin', origin, ...(sideBySide ? ['--side-by-side'] : [])]));
    const windows = await fingerprint(nsis.installer);
    assert.equal(windows.sha256, nsis.installerSha256, 'Installer changed during inspection');
    result.windows = { ...windows, packagedExeSha256: nsis.packagedExeSha256 };
    if (sideBySide) {
      assert.equal(nsis.identifier, 'com.klaxon.planner');
      assert.equal(nsis.productName, 'Klaxon Planner');
      const compiledPath = join(dirname(nsis.installer), '..', '..', 'klaxon-planner.exe');
      const compiled = await fingerprint(compiledPath);
      assert.equal(compiled.sha256, nsis.buildExeSha256, 'Compiled Planner changed after archive comparison');
      const fileVersion = windowsFileVersion(nsis.installer, version);
      const payloadFileVersion = windowsFileVersion(compiledPath, version);
      assert.deepEqual(await fingerprint(nsis.installer), windows, 'Installer changed while checking its FileVersion');
      assert.deepEqual(await fingerprint(compiledPath), compiled, 'Compiled Planner changed while checking its FileVersion');
      Object.assign(result.windows, { identifier: nsis.identifier, productName: nsis.productName, fileVersion, payloadFileVersion });
    }
  }
  assert.deepEqual(await fingerprint(apk), android, 'Android package changed during inspection');
  return result;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    root: { type: 'string' }, origin: { type: 'string' }, 'android-only': { type: 'boolean' }, 'side-by-side': { type: 'boolean' },
  } });
  console.log(JSON.stringify(await inspectPair(resolve(values.root ?? repo), values.origin,
    { androidOnly: values['android-only'], sideBySide: values['side-by-side'] }), null, 2));
}
