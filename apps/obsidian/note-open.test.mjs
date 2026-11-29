import assert from 'node:assert/strict';
import test from 'node:test';
import opener from './note-reference.cjs';

test('the registered handler opens the existing Markdown file only in the named vault', async () => {
  const vaultName = 'Work local';
  const original = 'Planning/First café #2.md';
  const renamed = 'Planning/Reviewed café.md';
  const files = new Map([[original, { path: original }]]);
  const opened = [], messages = [], lookups = [];
  let handle;
  opener.registerNoteOpener({
    app: {
      appId: 'local-vault-id', vault: { getName: () => vaultName, getFileByPath: path => {
        lookups.push(path);
        return files.get(path);
      } },
      workspace: { getLeaf: () => ({ openFile: async file => { opened.push(file.path); } }) },
    },
    registerObsidianProtocolHandler(name, action) { assert.equal(name, 'klaxon-open'); handle = action; },
  }, message => messages.push(message));
  await handle({ vault: 'Other', file: original });
  await handle({ vault: vaultName, file: '../note.md' });
  assert.deepEqual(lookups, []);
  await handle({ action: 'klaxon-open', vault: vaultName, file: original });
  files.delete(original);
  files.set(renamed, { path: renamed });
  await handle({ vault: vaultName, file: original });
  assert.match(messages.at(-1), /renamed|missing/i);
  await handle({ vault: 'local-vault-id', file: renamed });
  assert.deepEqual(opened, [original, renamed]);
  assert.deepEqual(Array.from(files.keys()), [renamed]);
});
