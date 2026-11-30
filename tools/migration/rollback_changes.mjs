import { isDeepStrictEqual } from 'node:util';

// Input is validated with the portable backup decoder before field names are
// printed. Array positions let the owner find even records with sensitive IDs.
export function portableDifferences(baseline, frozen, creationOrderedCollections) {
  const differences = [];
  if (baseline.workspaceName !== frozen.workspaceName) differences.push('changed workspaceName');
  for (const table of Object.keys(baseline).sort()) {
    if (table === 'workspaceName') continue;
    const before = baseline[table];
    const after = frozen[table];
    const beforeIds = new Set(before.map(row => row.publicId));
    const afterIndex = new Map(after.map((row, index) => [row.publicId, index]));
    for (const [i, row] of before.entries()) {
      const j = afterIndex.get(row.publicId);
      if (j === undefined) {
        differences.push(`removed ${table} baseline[${i}]`);
        continue;
      }
      const other = after[j];
      const fields = [...new Set([...Object.keys(row), ...Object.keys(other)])]
        .filter(key => !isDeepStrictEqual(row[key], other[key])).sort();
      if (fields.length) {
        differences.push(`changed ${table} baseline[${i}] frozen[${j}] fields=${fields.join(',')}`);
      }
    }
    for (const [j, row] of after.entries()) {
      if (!beforeIds.has(row.publicId)) differences.push(`added ${table} frozen[${j}]`);
    }
    if (creationOrderedCollections.has(table)) {
      const retained = before.filter(row => afterIndex.has(row.publicId)).map(row => row.publicId);
      const current = after.filter(row => beforeIds.has(row.publicId)).map(row => row.publicId);
      if (!isDeepStrictEqual(retained, current)) differences.push(`changed ${table} relative archive order`);
    }
  }
  return differences;
}
