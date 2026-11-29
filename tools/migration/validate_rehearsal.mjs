// Local, read-only adapter for the backend's TypeScript format validators.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { portableDifferences } from './rollback_changes.mjs';

const models = new URL('../../apps/backend/convex/model/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    // Convex bundles extensionless relative model imports; Node requires .ts.
    if (context.parentURL?.startsWith(models) && /^\.\/[\w-]+$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});

let decodeBackup, creationOrderedCollections, decodeBatchedLegacyArchive;
try {
  ({ decodeBackup, creationOrderedCollections } = await import(models + 'backupFormat.ts'));
  ({ decodeBatchedLegacyArchive } = await import(models + 'legacyImportFormat.ts'));
} catch {
  process.exitCode = 3;
}
if (!process.exitCode) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    if (process.argv[2] === 'rollback') {
      for (const raw of [input.baseline, input.frozen]) await decodeBackup(raw);
      // Compare the validated contents as recorded, including references that
      // a new restore would omit. The inventory never prints their values.
      const differences = portableDifferences(JSON.parse(input.baseline).payload, JSON.parse(input.frozen).payload,
        creationOrderedCollections);
      process.stdout.write(JSON.stringify({ differences }));
    } else {
      const { backup, ...source } = input;
      const { needsReview, timezone } = await decodeBatchedLegacyArchive(source);
      await decodeBackup(backup);
      process.stdout.write(JSON.stringify({ needsReview, timezone }));
    }
  } catch {
    process.exitCode = 1;
  }
}
