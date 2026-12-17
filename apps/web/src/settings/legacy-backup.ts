// Opens Klaxon 1 backups in the native apps. The native side decrypts each .klaxonbak with its
// passphrase and returns the three legacy import files (apps/native/src-tauri/src/legacy_backup.rs). A plain browser
// has no native side, so it keeps the three exported files as its only source.
import { nativeInvoke, nativeOwner } from '../native-development';
import { maxRehearsalBytes } from './legacy-rehearsal-capacity';

export const canOpenBackups = Boolean(nativeOwner);
export const maxBackups = 8;
// Android's file chooser fails on an extension it has no media type for, so only desktop filters by name.
export const backupAccept = nativeOwner && nativeOwner.platform !== 'android' ? '.klaxonbak' : undefined;
const maxBackupBytes = 256 * 1024 * 1024;
const minBackupBytes = 64;
// Each piece travels as base64 text in one command, which Android delivers as JSON. 768 KiB is about 1 MiB of text,
// below the size of the workspace export the Android app already sends in one command.
const pieceBytes = 768 * 1024;

export type LegacyArtifacts = { manifest: string; projection: string; report: string };
export type ChosenBackup = { file: File; passphrase: string };

/** A failure with a message for the owner. `backup` is the position of the backup to look at again. */
export class BackupError extends Error {
  constructor(message: string, readonly backup?: number, readonly passphrase = false) { super(message); }
}

export const tooLarge = 'A backup this size cannot be imported yet. Keep the backup and keep using Klaxon 1.';

function base64(bytes: Uint8Array) {
  let text = '';
  for (let start = 0; start < bytes.length; start += 0x8000) text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(text);
}

function describe(reason: unknown, names: string[]) {
  const failure = reason && typeof reason === 'object' ? reason as { code?: unknown; backup?: unknown; bytes?: unknown } : {};
  const backup = typeof failure.backup === 'number' && names[failure.backup] !== undefined ? failure.backup : undefined;
  const name = backup === undefined || names.length === 1 ? 'The backup' : '“' + names[backup] + '”';
  switch (failure.code) {
    case 'wrong_passphrase':
      return new BackupError(name + ' did not open with that passphrase. Check the passphrase and try again. If it is correct, the file is damaged.', backup, true);
    case 'not_a_backup':
      return new BackupError(name + ' is not a Klaxon 1 backup. Choose the .klaxonbak file that Klaxon 1 saved.', backup);
    case 'unsupported_container': case 'unsupported_key_derivation': case 'unsupported_schema':
      return new BackupError(name + ' comes from a version of Klaxon 1 that this import cannot read. Update Klaxon 1 to 0.10.3 or later, save a new backup and choose that one.', backup);
    case 'damaged_payload': case 'not_sqlite': case 'damaged_database': case 'incomplete_schema_history':
      return new BackupError(name + ' is damaged or incomplete. Save a new backup in Klaxon 1 and choose that one.', backup);
    case 'key_derivation_failed':
      return new BackupError('The app ran out of memory while opening the backup. Close other apps and try again.', backup);
    case 'over_limit':
      return new BackupError(`The backup holds ${Number(failure.bytes).toLocaleString()} bytes of import data. The rehearsal limit is 1 MiB (${maxRehearsalBytes.toLocaleString()} bytes). ${tooLarge}`);
    default:
      return new BackupError('The app could not read the backup. Choose the file and try again.');
  }
}

/**
 * Send the backups to the app and get the import files back. Resolves to nothing when `current` turns false,
 * which the caller uses to drop a result nobody is waiting for.
 */
export async function openBackups(backups: ChosenBackup[], current: () => boolean): Promise<LegacyArtifacts | undefined> {
  const names = backups.map(({ file }) => file.name);
  for (const [index, { file }] of backups.entries()) {
    const name = backups.length === 1 ? 'The backup' : '“' + file.name + '”';
    if (file.size < minBackupBytes) throw new BackupError(name + ' is not a Klaxon 1 backup. Choose the .klaxonbak file that Klaxon 1 saved.', index);
    if (file.size > maxBackupBytes) {
      throw new BackupError(`${name} is ${file.size.toLocaleString()} bytes. The app opens backups of up to 256 MiB (${maxBackupBytes.toLocaleString()} bytes).`, index);
    }
  }
  let staged = false;
  try {
    await nativeInvoke('legacy_backup_begin', { sizes: backups.map(({ file }) => file.size) });
    staged = true;
    for (const [index, { file }] of backups.entries()) {
      for (let start = 0; start < file.size; start += pieceBytes) {
        const piece = new Uint8Array(await file.slice(start, start + pieceBytes).arrayBuffer());
        if (!current()) return undefined;
        await nativeInvoke('legacy_backup_chunk', { index, chunk: base64(piece) });
      }
    }
    if (!current()) return undefined;
    // Converting takes the staged bytes whether it succeeds or not.
    staged = false;
    const { manifest, projection, report } = await nativeInvoke<LegacyArtifacts>('legacy_backup_convert',
      { passphrases: backups.map(({ passphrase }) => passphrase) });
    if ([manifest, projection, report].some(text => typeof text !== 'string')) throw new Error('Unexpected conversion result');
    return { manifest, projection, report };
  } catch (reason) {
    throw describe(reason, names);
  } finally {
    // Do not leave a half-sent backup in the app's memory.
    if (staged) {
      try { void nativeInvoke('legacy_backup_begin', { sizes: [] }).catch(() => undefined); } catch { /* no native side */ }
    }
  }
}
