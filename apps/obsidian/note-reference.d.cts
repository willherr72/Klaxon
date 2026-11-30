export function formatObsidianNote(vaultAlias: string, notePath: string): string | undefined;
export function validNotePath(value: unknown): value is string;
export function registerNoteOpener(plugin: unknown, notify?: (message: string) => void): void;
