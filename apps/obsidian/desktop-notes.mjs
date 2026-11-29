import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withDisposableObsidian } from '../../spikes/p0/obsidian-desktop-host.mjs';

// Run after build.mjs. All plugin installation and note writes occur in the fixture vault.
export async function verifyDesktopNotes(executable, checkPlanner, loopbackCertificatePin) {
  await withDisposableObsidian(executable, async ({ root, withVault }) => {
    const id = randomBytes(8).toString('hex');
    const vault = path.join(root, 'Klaxon ' + id);
    const install = path.join(vault, '.obsidian/plugins/klaxon-today');
    const source = 'Planning/First café note.md';
    const renamed = 'Planning/Renamed café note.md';
    const marker = 'Klaxon desktop source ' + id;
    await mkdir(install, { recursive: true });
    for (const file of ['main.js', 'manifest.json']) {
      await copyFile(new URL('./dist/' + file, import.meta.url), path.join(install, file));
    }
    await mkdir(path.join(vault, 'Planning'));
    await mkdir(path.join(vault, 'Other'));
    await writeFile(path.join(vault, source), marker + '\n\nUnselected fixture text');
    await writeFile(path.join(vault, 'Other/First café note.md'), 'Different note');
    await writeFile(path.join(vault, 'Control.md'), 'Control note');

    await withVault({ id, path: vault }, async (page, openNote, openLinkedNote) => {
      page.setDefaultTimeout(10000);
      const trustDialog = page.locator('.modal').filter({ hasText: 'If you do not fully trust the author of this vault' });
      await trustDialog.getByRole('button', { name: 'Trust author and enable plugins', exact: true }).click();
      await trustDialog.waitFor({ state: 'detached' });
      await page.evaluate(async () => {
        const plugins = window.app.plugins;
        await plugins.loadManifests();
        await plugins.enablePlugin('klaxon-today');
        if (!plugins.getPlugin('klaxon-today')) throw Error('Klaxon Today did not load in the fixture vault');
      });
      async function verifyLinkedNote(relativePath) {
        await openLinkedNote(relativePath);
        await page.waitForFunction(expected => window.app.workspace.getActiveFile()?.path === expected, relativePath);
        await page.locator('.workspace-leaf.mod-active').getByText(marker, { exact: true }).filter({ visible: true }).waitFor();
      }
      await openNote('Control.md');
      await verifyLinkedNote(source);
      if (checkPlanner) {
        await checkPlanner({ page, source, marker, openNote });
        await openNote(source);
      }
      await page.evaluate(async newPath => {
        await window.app.fileManager.renameFile(window.app.workspace.getActiveFile(), newPath);
      }, renamed);
      await openNote('Control.md');
      const missingNote = page.getByText('Note missing or renamed. Update its path in Klaxon.', { exact: true });
      await Promise.all([missingNote.waitFor(), openLinkedNote(source)]);
      assert.equal(await page.evaluate(() => window.app.workspace.getActiveFile()?.path), 'Control.md');
      await assert.rejects(stat(path.join(vault, source)), { code: 'ENOENT' });
      await verifyLinkedNote(renamed);
      assert.equal(await readFile(path.join(vault, 'Other/First café note.md'), 'utf8'), 'Different note');
    });
  }, { loopbackCertificatePin });
}

if (import.meta.main) {
  await verifyDesktopNotes(process.argv[2]);
  console.log('PASS: packaged plugin opened the exact note, reported the stale path, and reopened the renamed note in Windows Obsidian. Fixture removed.');
}
