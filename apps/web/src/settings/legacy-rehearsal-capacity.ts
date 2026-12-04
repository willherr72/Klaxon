import { fileHash } from './file-hash';

const projectedKinds = ['lanes', 'tasks', 'steps', 'reminders', 'captures', 'dayNotes'];
export const maxRehearsalBytes = 1024 * 1024;
export type BatchProgress = {
  workspacePublicId: string; runPublicId: string; completedBatches: number; totalBatches: number; complete: boolean;
};
export type PendingRehearsal = BatchProgress & { operationId: string; manifestHash: string; timezone: string; cleanupStep?: number };

// Mirrors the archive-wide bounds in the registered importer's decodeLegacyArchive.
// The service still verifies the checksums, versions and reconciliation evidence.
export async function checkRehearsalSelection(artifacts: { manifest: string; projection: string; report: string }, bytes: number) {
  const manifest = JSON.parse(artifacts.manifest);
  const projection = JSON.parse(artifacts.projection);
  const report = JSON.parse(artifacts.report);
  const sources = manifest?.sources;
  if (!sources || typeof sources !== 'object' || Array.isArray(sources) || !Array.isArray(report?.divergences)) {
    throw new Error('Missing archive counts');
  }
  const groups: unknown[] = [projection?.tombstones, report.issues, report.divergences,
    ...projectedKinds.map(kind => projection?.records?.[kind])];
  for (const decision of report.divergences) groups.push(decision?.candidates);
  let entries = 0;
  for (const group of groups) {
    if (!Array.isArray(group)) throw new Error('Missing archive counts');
    entries += group.length;
  }

  const sourceCount = Object.keys(sources).length;
  const problems = [];
  if (entries > 2000) {
    problems.push(`This export has ${entries.toLocaleString()} entries. The limit is 2,000 across projected rows, tombstones, review issues, divergences and candidate variants.`);
  }
  if (sourceCount < 1 || sourceCount > 8) {
    problems.push(`This export has ${sourceCount.toLocaleString()} source labels. A rehearsal supports 1 to 8.`);
  }
  if (problems.length) return { error: problems.join(' '), entries };
  if (manifest.status !== 'complete') return { error: 'Select a completed legacy export. Run the exporter’s verify command to check it.', entries };
  const encoder = new TextEncoder();
  for (const key of ['projection', 'report'] as const) {
    const name = key + '.json';
    if (await fileHash(encoder.encode(artifacts[key])) !== manifest.artifacts?.[name]) {
      return { error: name + ' checksum differs from the manifest. Select all three files from the same verified export.', entries };
    }
  }
  return { error: '', entries, batched: bytes > 512 * 1024 || entries > 1000 };
}
