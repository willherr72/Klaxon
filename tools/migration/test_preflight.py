"""Offline CLI capacity checks on disposable exports from schema 17."""

import hashlib
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from test_export_legacy import CLI, seed_fixture


class PreflightTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.db = self.root / "private-source.sqlite"
        self.out = self.root / "private-export"
        seed_fixture(self.db)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE thoughts SET body='private-capture 日本語'")
            db.execute("UPDATE reminders SET task_sort_key=1 WHERE silent=1")

    def cli(self, command, status, *args):
        result = subprocess.run([sys.executable, "-B", str(CLI), command, "--output", str(self.out), *args],
                                cwd=self.root, capture_output=True, text=True, encoding="utf-8", timeout=20)
        self.assertEqual(result.returncode, status, result.stderr + result.stdout)
        self.assertNotIn("private-", result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result.stdout

    def export(self, *sources):
        self.cli("export", 0, *(arg for i, source in enumerate(sources or [self.db])
                                for arg in ("--source", f"private-{i}={source}")))

    def read(self, name):
        return json.loads((self.out / (name + ".json")).read_bytes())

    def replace_artifact(self, name, data):
        file = name + ".json"
        (self.out / file).write_bytes(data)
        manifest = self.read("manifest")
        manifest["artifacts"][file] = hashlib.sha256(data).hexdigest()
        (self.out / "manifest.json").write_bytes(json.dumps(manifest).encode())

    def test_all_evidence_counts_and_read_only(self):
        second = self.root / "copy.sqlite"
        shutil.copyfile(self.db, second)
        with closing(sqlite3.connect(second)) as db, db:
            db.execute("UPDATE thoughts SET body='changed'")
            db.execute("INSERT INTO tombstones VALUES('absent',3)")
        self.export(self.db, second)
        before = {f: (f.read_bytes(), f.stat().st_mtime_ns) for f in self.out.iterdir()}
        out = self.cli("preflight", 0)
        self.assertIn("Projected records: 8", out)
        self.assertIn("Tombstones: 1", out)
        self.assertIn("Report issues: 1", out)
        self.assertIn("Divergence decisions: 1", out)
        self.assertIn("Divergence candidates: 2", out)
        self.assertIn("Work units: 13 / 2000", out)
        self.assertIn("Import method: single transaction", out)
        self.assertIn("Sources: 2 / 8", out)
        self.assertEqual(before, {f: (f.read_bytes(), f.stat().st_mtime_ns) for f in self.out.iterdir()})

    def test_combined_original_utf8_byte_boundary(self):
        self.export()
        path = self.out / "manifest.json"
        original = path.read_bytes()
        combined = sum(f.stat().st_size for f in self.out.glob("*.json"))
        for size, method in [(524288, "single transaction"), (524289, "resumable batches"),
                             (1048576, "resumable batches"), (1048577, None)]:
            path.write_bytes(original + b" " * (size - combined))
            out = self.cli("preflight", 0 if method else 2)
            self.assertIn(f"Combined UTF-8 bytes: {size} / 1048576", out)
            if method:
                self.assertIn(f"Import method: {method}", out)
            else:
                self.assertNotIn("Import method:", out)

    def test_work_boundary_in_exported_rows(self):
        previous = 9
        for rows, method in [(1000, "single transaction"), (1001, "resumable batches"),
                             (2000, "resumable batches"), (2001, None)]:
            with closing(sqlite3.connect(self.db)) as db, db:
                db.executemany("INSERT INTO thoughts VALUES(?, 'sample', '[]', 1, 2)",
                               ((f"row-{i}",) for i in range(previous, rows)))
            previous = rows
            self.out = self.root / str(rows)
            self.export()
            out = self.cli("preflight", 0 if method else 2)
            self.assertIn(f"Work units: {rows} / 2000", out)
            if method:
                self.assertIn(f"Import method: {method}", out)

    def test_source_boundary_preserves_all_sources(self):
        sources = [self.db]
        for i in range(1, 9):
            sources.append(self.root / f"copy-{i}.sqlite")
            shutil.copyfile(self.db, sources[-1])
        for n, status in [(8, 0), (9, 2)]:
            self.out = self.root / str(n)
            self.export(*sources[:n])
            self.assertIn(f"Sources: {n} / 8", self.cli("preflight", status))

    def test_row_array_limits_do_not_block_archive(self):
        for n, affected in [(500, 0), (501, 1)]:
            with closing(sqlite3.connect(self.db)) as db, db:
                db.execute("UPDATE reminders SET tags=?,repeat_rule=? WHERE id='r'",
                           (json.dumps(["tag"] * n), json.dumps({"kind": "weekly", "weekdays": [0] * n})))
            self.out = self.root / str(n)
            self.export()
            out = self.cli("preflight", 0)
            self.assertIn(f"Largest tags array: {n} / 500", out)
            self.assertIn(f"Largest weekly weekdays array: {n} / 500", out)
            self.assertIn(f"Projected rows exceeding either array limit: {affected}", out)

    def test_missing_incomplete_and_mixed_exports(self):
        self.cli("preflight", 1)
        self.export()
        report_path = self.out / "report.json"
        original = report_path.read_bytes()
        second = self.root / "different"
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("INSERT INTO settings VALUES('private-key','private-value')")
        first = self.out
        self.out = second
        self.export()
        self.out = first
        shutil.copyfile(second / "report.json", report_path)
        self.cli("preflight", 1)
        report_path.unlink()
        self.cli("preflight", 1)
        report_path.write_bytes(original)
        manifest = self.read("manifest")
        manifest["status"] = "writing"
        (self.out / "manifest.json").write_text(json.dumps(manifest))
        self.cli("preflight", 1)

    def test_invalid_even_when_oversize_and_rehashed(self):
        self.export()
        report = self.read("report")
        report["outputCounts"]["lanes"] += 1
        for bad in (b"\xff", b"{", b'{"status":0,"status":1}', b'{"format":"private-example"}',
                    json.dumps(report).encode(), json.dumps({**report, "issues": {}}).encode()):
            self.replace_artifact("report", bad + b" " * 524288)
            self.cli("preflight", 1)

    def test_malformed_accounting_fields_with_matching_checksums(self):
        self.export()
        original = {name: (self.out / (name + ".json")).read_bytes() for name in ("manifest", "projection", "report")}
        for name, field, value in [
            ("projection", "version", True), ("projection", "sourceSchemaVersion", 18),
            ("projection", "format", "klaxon-legacy-report"), ("projection", "observedOrder", {}),
            ("projection", "records", {"unknown": []}), ("projection", "tombstones", [None]),
            ("report", "issueCounts", {"private-issue": 1}), ("report", "divergences", [{"candidates": "x"}]),
            ("report", "outputStates", {"tasks": {}, "reminders": {}}),
            ("manifest", "sources", {"private-0": {"sha256": "a"*64}}),
        ]:
            with self.subTest(name=name, field=field):
                for file, data in original.items():
                    (self.out / (file + ".json")).write_bytes(data)
                document = self.read(name)
                document[field] = value
                data = json.dumps(document).encode()
                if name == "manifest":
                    (self.out / "manifest.json").write_bytes(data)
                else:
                    self.replace_artifact(name, data)
                self.cli("preflight", 1)


if __name__ == "__main__":
    unittest.main()
