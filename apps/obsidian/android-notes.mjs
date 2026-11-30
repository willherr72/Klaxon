import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dismissFirstBootDialog, focus, tapNode, visibleNodes, withEmulator } from '../native/smoke/android-emulator.mjs';

const apk = fileURLToPath(new URL('../../spikes/p0/native/.run/Obsidian-1.15.1.apk', import.meta.url));
const digest = '577cd2e1289c00a6c11b230b7bc562029a116382cb2b9dea2a24b5bb7495836e';
const vault = 'Klaxon Démo';
const source = 'Planning/Café #50%.md';
const renamed = 'Planning/Café #50%-reviewed.md';
const targetBody = 'Synthetic target marker';
const controlBody = 'Synthetic control marker';
const missing = 'Note missing or renamed. Update its path in Klaxon.';
const guestVault = '/sdcard/Documents/' + vault;

async function stageVault(root) {
  const local = join(root, vault);
  const config = join(local, '.obsidian');
  const plugins = join(config, 'plugins/klaxon-today');
  await mkdir(plugins, { recursive: true });
  for (const file of ['main.js', 'manifest.json']) {
    await copyFile(new URL('./dist/' + file, import.meta.url), join(plugins, file));
  }
  await writeFile(join(config, 'community-plugins.json'), '["klaxon-today"]');
  await mkdir(join(local, 'Planning'));
  await mkdir(join(local, 'Other'));
  await writeFile(join(local, source), targetBody);
  await writeFile(join(local, 'Other', basename(source)), 'Synthetic decoy marker');
  await writeFile(join(local, 'Control.md'), controlBody);
  return local;
}

export function nodeWithLabel(nodes, label) {
  return nodes.find(node => node.includes('text="' + label + '"') || node.includes('content-desc="' + label + '"'));
}

export async function waitFor(description, check) {
  const deadline = Date.now() + 90_000;
  do {
    try {
      if (check()) return;
    } catch (error) {
      // Android occasionally kills the UI hierarchy dump while a new window opens.
      if (error.status !== 137 || !error.message.includes('uiautomator dump /dev/tty')) throw error;
    }
    await delay(350);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

export async function withInstalledObsidianNotes(root, adb, action, prepareVault) {
  assert.equal(createHash('sha256').update(await readFile(apk)).digest('hex'), digest, 'Expected the pinned Obsidian APK');
  const local = await stageVault(root);
  if (prepareVault) await prepareVault(local);
  const installed = () => adb('shell', 'pm', 'list', 'packages', '-u', '--user', '0', 'md.obsidian');
  assert.equal(installed(), '');
  assert.match(adb('install', apk), /Success/);
  try {
    adb('push', local, '/sdcard/Documents/');
    adb('shell', 'appops', 'set', 'md.obsidian', 'MANAGE_EXTERNAL_STORAGE', 'allow');
    adb('shell', 'am', 'start', '-n', 'md.obsidian/.MainActivity');
    async function press(label) {
      await waitFor('button ' + label, () => {
        const window = focus(adb);
        dismissFirstBootDialog(adb, window);
        return tapNode(adb, nodeWithLabel(visibleNodes(adb), label), window);
      });
    }
    for (const label of ['Use my existing vault', 'On this device', 'Choose folder', vault,
      'USE THIS FOLDER', 'ALLOW', 'Trust author and enable plugins']) {
      await press(label);
    }
    // Accepting trust opens plugin settings asynchronously. Start the test in the
    // approved vault after its installed plugins have loaded on a fresh launch.
    await waitFor('approved community plugin settings', () => nodeWithLabel(visibleNodes(adb), 'Current plugins'));
    adb('shell', 'am', 'force-stop', 'md.obsidian');
    adb('shell', 'am', 'start', '-n', 'md.obsidian/.MainActivity');
    await waitFor('reopened vault', () => nodeWithLabel(visibleNodes(adb), 'Go to file'));
    function dispatch(file) {
      const uri = 'obsidian://klaxon-open?vault=' + encodeURIComponent(vault) + '&file=' + encodeURIComponent(file);
      const result = adb('shell', `am start -W -a android.intent.action.VIEW -p md.obsidian -d '${uri}'`);
      assert.match(result, /Status: ok/);
      assert.match(result, /Activity: md\.obsidian\/\.MainActivity/);
    }
    function showsNote(nodes, file, marker) {
      return nodeWithLabel(nodes, basename(file, '.md') + ' - Obsidian')
        && (nodeWithLabel(nodes, marker) || nodeWithLabel(nodes, marker + '&#10;'));
    }
    async function openNote(file, marker) {
      dispatch(file);
      await waitFor('active note and body for ' + file, () => showsNote(visibleNodes(adb), file, marker));
    }
    await openNote('Control.md', controlBody);
    const assertSourceVisible = () => waitFor('active source title and body',
      () => showsNote(visibleNodes(adb), source, targetBody));
    const planningFiles = () => adb('shell', "ls -A '" + guestVault + "/Planning'");
    async function renameSourceAndOpenControl() {
      await assertSourceVisible();
      await press('More options');
      await press('Rename...');
      await waitFor('note title dialog', () => nodeWithLabel(visibleNodes(adb), 'Note title'));
      adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END');
      adb('shell', 'input', 'text', '-reviewed');
      await press('Save');
      await waitFor('renamed file on disk', () => planningFiles() === basename(renamed));
      await openNote('Control.md', controlBody);
    }
    async function assertMissingVisible() {
      await waitFor('stale-path notice over the control note', () => {
        const nodes = visibleNodes(adb);
        return showsNote(nodes, 'Control.md', controlBody) && nodeWithLabel(nodes, missing);
      });
      assert.equal(planningFiles(), basename(renamed));
    }
    async function assertRenamedVisible() {
      await waitFor('active renamed title and body', () => showsNote(visibleNodes(adb), renamed, targetBody));
      assert.equal(adb('shell', "cat '" + guestVault + "/Other/" + basename(source) + "'"), 'Synthetic decoy marker');
      assert.equal(planningFiles(), basename(renamed));
    }
    await action({ vault, source, renamed, targetBody, dispatch, press, assertSourceVisible,
      renameSourceAndOpenControl, assertMissingVisible, assertRenamedVisible });
  } finally {
    assert.equal(adb('uninstall', 'md.obsidian'), 'Success');
    assert.equal(installed(), '');
  }
}

async function verifyNotes(_adb, fixture) {
  fixture.dispatch(source);
  await fixture.assertSourceVisible();
  console.log('Opened ' + source + ' with its own body in ' + vault + '.');
  await fixture.renameSourceAndOpenControl();
  fixture.dispatch(source);
  await fixture.assertMissingVisible();
  console.log('Stale link kept Control.md visible, showed the missing-note notice and left only the renamed file in Planning.');
  fixture.dispatch(renamed);
  await fixture.assertRenamedVisible();
  console.log('Opened ' + renamed + ' with its original body. The same-named decoy retained its own body.');
}

export async function withOfflineObsidian(action, prepareVault) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'p5-obsidian-'));
  try {
    await withEmulator(root, join(process.env.LOCALAPPDATA, 'Android/Sdk'), adb =>
      withInstalledObsidianNotes(root, adb, fixture => action(adb, fixture), prepareVault));
  } catch (error) {
    // Keep the original Android failure visible if Windows also reports a cleanup error.
    console.error(error);
    throw error;
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^p5-obsidian-[a-z0-9]+$/i);
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 300 });
  }
  console.log('Removed the disposable Obsidian install, emulator and vault.');
}

if (import.meta.main) await withOfflineObsidian(verifyNotes);
