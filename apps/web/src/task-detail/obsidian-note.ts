// Portable note references always carry the logical alias. Device vault names
// and IDs are substituted only when the user opens the note on that device.
const prefix = "obsidian://open?";
const invalidCharacter = /[\p{Cc}\p{Cf}\p{Cs}<>:"/\\|?*]/u;
const reservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function safeName(value: string) {
  return value.length > 0 && !invalidCharacter.test(value) &&
    !/[. ]$/u.test(value) && !reservedName.test(value);
}

export function validVaultAlias(value: string) {
  return typeof value === "string" && value.length <= 128 && value === value.trim() && safeName(value);
}

export function validNotePath(value: string) {
  return typeof value === "string" && value.length <= 1024 && /\.md$/iu.test(value) &&
    value.split("/").every(safeName);
}

export function formatObsidianNote(vaultAlias: string, notePath: string) {
  if (!validVaultAlias(vaultAlias) || !validNotePath(notePath)) return undefined;
  const address = prefix + "vault=" + encodeURIComponent(vaultAlias) + "&file=" + encodeURIComponent(notePath);
  return address.length <= 4096 ? address : undefined;
}

export function parseObsidianNote(url: string) {
  if (typeof url !== "string" || url.length > 4096 || !url.startsWith(prefix)) return undefined;
  const query = new URLSearchParams(url.slice(prefix.length));
  const vaultAlias = query.get("vault");
  const notePath = query.get("file");
  if (vaultAlias === null || notePath === null || formatObsidianNote(vaultAlias, notePath) !== url) return undefined;
  return { vaultAlias, notePath };
}

export function localObsidianNoteUrl(localVault: string, notePath: string) {
  return formatObsidianNote(localVault, notePath)?.replace(prefix, "obsidian://klaxon-open?");
}
