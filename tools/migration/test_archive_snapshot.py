"""Project the authenticated database image kept inside a v1 archive."""

import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import legacy_source

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "spikes" / "migration"))
from probe import seed_fixture


class ArchiveSnapshotTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = Path(scratch.name) / "test.sqlite"
        seed_fixture(self.path)

    def test_self_contained_wal_backup_includes_only_committed_edits(self):
        with closing(sqlite3.connect(self.path)) as writer:
            self.assertEqual(writer.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            writer.execute("PRAGMA wal_autocheckpoint=0")
            writer.execute("UPDATE task_steps SET title='Committed in WAL' WHERE id='s'")
            writer.commit()
            writer.execute("UPDATE task_steps SET title='Still uncommitted' WHERE id='s'")
            with closing(sqlite3.connect(self.path)) as reader, closing(sqlite3.connect(":memory:")) as backup:
                reader.backup(backup)
                image = backup.serialize()
            self.assertEqual(image[18:20], b"\x02\x02")
            original = legacy_source.read_snapshot(self.path, "phone")
            from_archive = legacy_source.read_archive_snapshot(image, "phone")
            writer.commit()
            self.assertNotEqual(legacy_source.read_snapshot(self.path, "phone").sha256, from_archive.sha256)

        self.assertEqual(original, from_archive)
        step = next(c for c in from_archive.candidates if c.kind == "steps" and c.legacy_id == "s")
        self.assertEqual(step.record["title"], "Committed in WAL")
        self.assertEqual(image[18:20], b"\x02\x02")

    def test_large_page_image_uses_private_read_only_connection(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("PRAGMA page_size=65536")
            db.execute("VACUUM")
        image = self.path.read_bytes()
        self.assertEqual(image[16:18], b"\0\x01")
        expected = legacy_source.read_snapshot(self.path, "desktop")
        extract = legacy_source.extract

        def inspect(db, origin, frozen_v16):
            self.assertFalse(frozen_v16)
            self.assertEqual([row[2] for row in db.execute("PRAGMA database_list")], [""])
            for setting, value in (("query_only", 1), ("trusted_schema", 0), ("temp_store", 2)):
                self.assertEqual(db.execute("PRAGMA " + setting).fetchone()[0], value)
            return extract(db, origin)

        with patch.object(legacy_source, "extract", side_effect=inspect):
            self.assertEqual(legacy_source.read_archive_snapshot(image, "desktop"), expected)

    def test_incomplete_ambiguous_or_corrupt_image_is_rejected(self):
        image = self.path.read_bytes()
        page_size = int.from_bytes(image[16:18], "big")
        cases = {
            "short header": image[:40],
            "partial page": image[:-1],
            "missing page": image[:-page_size],
            "extra page": image + bytes(page_size),
            "bad magic": b"?" + image[1:],
            "invalid page size": image[:16] + b"\x03\x00" + image[18:],
            "unrecognized journal format": image[:18] + b"\x03\x03" + image[20:],
            "mixed journal format": image[:18] + b"\x01\x02" + image[20:],
            "obsolete page count": image[:92] + bytes(4) + image[96:],
            "missing schema root": image[:100] + bytes(page_size - 100) + image[page_size:],
        }
        for name, data in cases.items():
            with self.subTest(name=name), self.assertRaises(legacy_source.MigrationError):
                legacy_source.read_archive_snapshot(data, "phone")

    def test_unsupported_schema_is_rejected(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT INTO schema_version VALUES(18)")
        with self.assertRaisesRegex(legacy_source.MigrationError, "unsupported schema version"):
            legacy_source.read_archive_snapshot(self.path.read_bytes(), "phone")

    def test_encrypted_backup_database_requires_complete_schema_history(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM schema_version WHERE version=8")
        with self.assertRaisesRegex(legacy_source.MigrationError, "schema migration history"):
            legacy_source.read_archive_snapshot(self.path.read_bytes(), "phone")
