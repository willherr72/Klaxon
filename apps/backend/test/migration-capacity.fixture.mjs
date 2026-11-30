import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../tools/migration/export_legacy.py", import.meta.url));
const probe = fileURLToPath(new URL("../../../spikes/migration/", import.meta.url));

const artifactNames = ["manifest.json", "projection.json", "report.json"];

export async function exportArchive(directory, entries, taskCount, targetBytes) {
  const database = join(directory, `source-${entries}.sqlite`);
  const output = join(directory, `export-${entries}`);
  const seed = [
    "from probe import schema_scripts",
    "import sqlite3, sys",
    "with sqlite3.connect(sys.argv[1]) as db:",
    "    db.execute('CREATE TABLE schema_version(version INTEGER PRIMARY KEY)')",
    "    for version, sql in enumerate(schema_scripts(), start=1):",
    "        db.executescript(f'BEGIN;{sql}; INSERT INTO schema_version VALUES({version}); COMMIT;')",
    "    lanes, = db.execute('SELECT COUNT(*) FROM task_lanes').fetchone()",
    "    lane, = db.execute('SELECT id FROM task_lanes WHERE is_default=1').fetchone()",
    "    tasks = int(sys.argv[3])",
    "    db.executemany('INSERT INTO reminders(id,title,due_at,priority,state,created_at,updated_at,silent,task_lane_id,task_sort_key) VALUES (?,?,0,1,?,?,?,?,?,?)',",
    "                   [(f't-{i}', f'Plan {i}', 'pending', 1, 2, 1, lane, i) for i in range(tasks)])",
    "    db.executemany('INSERT INTO task_steps VALUES (?,?,?,?,?,1,2)',",
    "                   [(f's-{i}-{step}', f't-{i}', f'Step {step}', step, step) for i in range(tasks) for step in (0,1)])",
    "    count = int(sys.argv[2]) - lanes - 3 * tasks",
    "    db.executemany('INSERT INTO thoughts(id,body,tags,created_at,updated_at) VALUES (?,?,?,?,?)',",
    "                   [(str(i), 'Capacity fixture', '[]', 1, 2) for i in range(count)])",
  ].join("\n");
  execFileSync("python", ["-B", "-c", seed, database, String(entries), String(taskCount)], { cwd: probe, windowsHide: true });
  const exportTo = path => execFileSync("python", ["-B", cli, "export", "--source", "desktop=" + database,
    "--output", path], { windowsHide: true });
  if (targetBytes) {
    const baseline = join(directory, "baseline");
    exportTo(baseline);
    const stats = await Promise.all(artifactNames.map(name => stat(join(baseline, name))));
    const extra = targetBytes - stats.reduce((total, file) => total + file.size, 0);
    assert.ok(extra > 0);
    const fill = [
      "import sqlite3, sys",
      "with sqlite3.connect(sys.argv[1]) as db:",
      "    ids = [row[0] for row in db.execute('SELECT id FROM thoughts ORDER BY id')]",
      "    size, remainder = divmod(int(sys.argv[2]), len(ids))",
      "    db.executemany('UPDATE thoughts SET body = body || ? WHERE id = ?',",
      "                   [('x' * (size + (i < remainder)), key) for i, key in enumerate(ids)])",
    ].join("\n");
    execFileSync("python", ["-B", "-c", fill, database, String(extra)], { windowsHide: true });
  }
  exportTo(output);
  const check = spawnSync("python", ["-B", cli, "preflight", "--output", output], { encoding: "utf8", windowsHide: true });
  assert.ifError(check.error);
  assert.equal(check.status, entries > 2000 || targetBytes > 1024 * 1024 ? 2 : 0, check.stderr);
  assert.match(check.stdout, new RegExp(`Work units: ${entries} / 2000`));
  if (targetBytes) assert.match(check.stdout, new RegExp(`Combined UTF-8 bytes: ${targetBytes} / 1048576`));
  const [manifest, projection, report] = await Promise.all(["manifest", "projection", "report"].map(
    name => readFile(join(output, name + ".json"), "utf8")));
  return { manifest, projection, report };
}
