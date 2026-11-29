import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const bundleMarker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
const nsisMarker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS');

export function validateWindowsVersion(fileVersion, version, label = 'installer') {
  if (fileVersion !== `${version}.0`) throw new Error(`Windows ${label} FileVersion ${fileVersion} must equal ${version}.0`);
  return fileVersion;
}

export function verifyWindowsFileVersions(installerResource, payloadResource, version) {
  function fixedVersion(resource, label) {
    // 7-Zip renders VS_FIXEDFILEINFO before the localized string table in .rsrc/version.txt.
    const match = /^\uFEFF?FILEVERSION[ \t]+(\d+,\d+,\d+,\d+)\r?\n/.exec(resource.toString('utf16le'));
    if (!match) throw new Error(`Missing numeric PE FileVersion in Windows ${label}`);
    return validateWindowsVersion(match[1].replaceAll(',', '.'), version, label);
  }
  return {
    fileVersion: fixedVersion(installerResource, 'installer'),
    payloadFileVersion: fixedVersion(payloadResource, 'payload'),
  };
}

export function verifyWindowsPayload(compiled, packaged) {
  const pe = packaged.length >= 64 && packaged.toString('ascii', 0, 2) === 'MZ' ? packaged.readUInt32LE(60) : -1;
  if (pe < 64 || pe + 26 > packaged.length || packaged.readUInt32LE(pe) !== 0x4550 ||
      packaged.readUInt16LE(pe + 4) !== 0x8664 || packaged.readUInt16LE(pe + 24) !== 0x20b ||
      (packaged.readUInt16LE(pe + 22) & 0x2002) !== 0x0002) { // Executable image, DLL flag clear.
    throw new Error('Expected the packaged planner to be an x64 PE32+ executable');
  }
  if (!compiled.equals(packaged)) {
    // Tauri can stamp its bundle type while creating the archive and then restore the build output.
    const offset = compiled.indexOf(bundleMarker);
    if (offset < 0 || compiled.indexOf(bundleMarker, offset + 1) !== -1 ||
        !compiled.subarray(0, offset).equals(packaged.subarray(0, offset)) ||
        !nsisMarker.equals(packaged.subarray(offset, offset + nsisMarker.length)) ||
        !compiled.subarray(offset + bundleMarker.length).equals(packaged.subarray(offset + nsisMarker.length))) {
      throw new Error('Packaged klaxon.exe does not match the compiled planner');
    }
  }
  return createHash('sha256').update(packaged).digest('hex');
}

export async function inspectWindowsPayload(installer, compiledFile) {
  const archive = resolve(installer);
  function sevenZip(args, maxBuffer) {
    const result = spawnSync('7z', args, { windowsHide: true, maxBuffer });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Could not inspect the release NSIS archive: ' + result.stderr.toString().trim());
    return result.stdout;
  }
  const listing = sevenZip(['l', '-tNsis', '-ba', '-slt', archive], 8 * 1024 * 1024).toString('utf8');
  const members = listing.split(/\r?\n/).filter(line => /^Path = klaxon\.exe$/i.test(line));
  if (members.length !== 1) throw new Error('Expected exactly one root klaxon.exe in the NSIS archive');
  const compiled = await readFile(compiledFile);
  const packaged = sevenZip(['x', '-tNsis', '-so', archive, members[0].slice('Path = '.length)], compiled.length + 65536);
  return verifyWindowsPayload(compiled, packaged);
}
