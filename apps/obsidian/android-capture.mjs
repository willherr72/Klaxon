import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { focus, tapNode, visibleNodes } from '../native/smoke/android-emulator.mjs';
import { nodeWithLabel, waitFor, withOfflineObsidian } from './android-notes.mjs';

const capturePath = 'Planning/Mobile capture.md';
const selection = 'Review sprint notes';
const noteBody = 'First paragraph stays private.\n\n' + selection + '\n\nLast paragraph stays private.';
const blockPath = 'Mobile tasks.md';
const markerName = 'mobile-review';
const offline = 'Could not reach Klaxon. Check the connection and refresh.';

export async function prepareCaptureVault(vault) {
  await writeFile(join(vault, capturePath), noteBody);
  await writeFile(join(vault, blockPath), '```klaxon-today\n```');
  await writeFile(join(vault, '.obsidian/hotkeys.json'), JSON.stringify({
    'klaxon-today:connect': [{ modifiers: ['Ctrl', 'Shift'], key: 'K' }],
    'klaxon-today:capture-selection': [{ modifiers: ['Ctrl', 'Shift'], key: 'J' }],
  }));
}

async function reviewCapture(adb, { dispatch, press, vault }) {
  const nodes = () => visibleNodes(adb);
  const shown = text => waitFor(text, () => nodeWithLabel(nodes(), text));
  const key = (...keys) => adb('shell', 'input', keys.length === 1 ? 'keyevent' : 'keycombination',
    ...keys.map(code => 'KEYCODE_' + code));
  const type = text => adb('shell', 'input', 'text', text.replaceAll(' ', '%s'));
  const sourceHash = () => adb('shell', `sha256sum '/sdcard/Documents/${vault}/${capturePath}'`).split(/\s+/)[0];
  const originalHash = sourceHash();
  assert.match(originalHash, /^[a-f0-9]{64}$/);

  key('CTRL_LEFT', 'COMMA');
  await shown('Settings');
  if (adb('shell', 'dumpsys', 'input_method').includes('mInputShown=true')) key('BACK');
  await press('Keychain');
  await press('Add secret');
  await shown('Enter your secret.');
  type(markerName);
  key('TAB'); // Show secret toggle
  key('TAB'); // Value field
  type('klx_' + '0'.repeat(64)); // Inert fixture value, never issued by Klaxon.
  await press('Save');
  await shown(markerName);
  adb('shell', 'am', 'force-stop', 'md.obsidian');
  adb('shell', 'am', 'start', '-W', '-n', 'md.obsidian/.MainActivity');
  await waitFor('reopened vault', () => {
    const current = nodes();
    return nodeWithLabel(current, 'Go to file') || nodeWithLabel(current, 'Control - Obsidian');
  });
  dispatch(capturePath);
  await shown('Mobile capture - Obsidian');
  key('CTRL_LEFT', 'SHIFT_LEFT', 'K');
  await shown('Connect Klaxon');
  const fields = nodes().filter(node => node.includes('class="android.widget.EditText"'));
  assert.ok(tapNode(adb, fields.at(-2), focus(adb)));
  type('https://127.0.0.1:1');
  key('TAB');
  type('offline-workspace');
  key('TAB');
  key('ENTER');
  await press(markerName);
  await press('Allow selected text capture this session');
  await press('Connect for this session');
  await waitFor('connection dialog to close', () => {
    const current = nodes();
    return nodeWithLabel(current, 'Mobile capture - Obsidian') && !nodeWithLabel(current, 'Connect Klaxon');
  });

  const editor = nodes().find(node => node.includes('class="android.widget.EditText"') && node.includes('First paragraph stays private.'));
  assert.ok(tapNode(adb, editor, focus(adb)));
  key('CTRL_LEFT', 'MOVE_HOME');
  key('DPAD_DOWN');
  key('DPAD_DOWN');
  key('MOVE_HOME');
  key('SHIFT_LEFT', 'MOVE_END');
  key('CTRL_LEFT', 'SHIFT_LEFT', 'J');
  await shown('Capture selected text in Klaxon');
  const review = nodes();
  assert.ok(nodeWithLabel(review, capturePath));
  const title = nodeWithLabel(review, selection);
  assert.ok(title?.includes('class="android.widget.EditText"'));
  assert.ok(tapNode(adb, title, focus(adb)));
  key('CTRL_LEFT', 'A');
  type('Reviewed selection');
  key('TAB');
  type('Portable');
  key('TAB');
  const edited = nodes();
  assert.ok(nodeWithLabel(edited, 'Reviewed selection'));
  assert.ok(nodeWithLabel(edited, 'Portable'));
  assert.ok(nodeWithLabel(edited, 'Send to Klaxon')?.includes('enabled="false"'));
  assert.ok(nodeWithLabel(edited, 'Offline. Reconnect to send this capture.'));
  await press('Close');
  await waitFor('closed review over its source note', () => {
    const current = nodes();
    return nodeWithLabel(current, 'Mobile capture - Obsidian') && !nodeWithLabel(current, 'Capture selected text in Klaxon');
  });
  assert.equal(sourceHash(), originalHash);
  console.log('Selected only the middle paragraph, reviewed its title and relative path, edited the draft and closed it. Send was disabled offline and the note retained all three paragraphs.');

  dispatch(blockPath);
  await press('Current view: editing Click to read Ctrl+Click to open to the right');
  await waitFor('offline Today block', () => {
    const current = nodes();
    return nodeWithLabel(current, 'Mobile tasks - Obsidian') && nodeWithLabel(current, 'Planned today')
      && nodeWithLabel(current, offline) && nodeWithLabel(current, 'Refresh');
  });
  console.log('Reading view rendered the Today block with its offline message and Refresh control.');

  adb('shell', 'am', 'force-stop', 'md.obsidian');
  adb('shell', 'am', 'start', '-W', '-n', 'md.obsidian/.MainActivity');
  dispatch(blockPath);
  await shown('Disconnected. Use the Klaxon connect command.');
  assert.ok(nodeWithLabel(nodes(), 'Refresh')?.includes('enabled="false"'));
  dispatch(capturePath);
  await shown('Mobile capture - Obsidian');
  const edit = 'Current view: reading Click to edit Ctrl+Click to open to the right';
  if (nodeWithLabel(nodes(), edit)) await press(edit);
  await shown('Current view: editing Click to read Ctrl+Click to open to the right');
  key('CTRL_LEFT', 'SHIFT_LEFT', 'J');
  await shown('Connect with Allow selected text capture this session enabled.');
  assert.equal(sourceHash(), originalHash);
  console.log('A new Obsidian process required reconnection and fresh capture opt-in. The source note was unchanged.');
}

if (import.meta.main) await withOfflineObsidian(reviewCapture, prepareCaptureVault);
