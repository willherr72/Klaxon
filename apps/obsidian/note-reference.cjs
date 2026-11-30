const { formatObsidianNote, validVaultAlias, validNotePath } = require('../backend/convex/model/obsidianNoteUri.ts');

function registerNoteOpener(plugin, notify = message => new (require('obsidian').Notice)(message)) {
  if (typeof plugin.registerObsidianProtocolHandler !== 'function') return;
  plugin.registerObsidianProtocolHandler('klaxon-open', async ({ vault, file }) => {
    const app = plugin.app;
    if (!validVaultAlias(vault) || (vault !== app.vault.getName() && vault !== app.appId)) {
      notify('Check the local vault selected for this Klaxon note.');
      return;
    }
    if (!validNotePath(file)) {
      notify('This Klaxon reference needs a vault-relative Markdown path.');
      return;
    }
    try {
      const note = app.vault.getFileByPath(file);
      if (!note || note.path !== file) {
        notify('Note missing or renamed. Update its path in Klaxon.');
        return;
      }
      await app.workspace.getLeaf(false).openFile(note);
    } catch {
      notify('Obsidian could not open this note.');
    }
  });
}

module.exports = { registerNoteOpener, formatObsidianNote, validNotePath };
