import contextlib
import getpass
import io
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

import archive_reader
from legacy_source import MigrationError


class ArchiveReaderTests(unittest.TestCase):
    def test_requires_a_terminal_before_building_or_prompting(self):
        with (patch.object(archive_reader, "has_interactive_input", return_value=False),
              patch.object(archive_reader, "build_verifier") as build,
              patch.object(archive_reader, "read_hidden_passphrase") as prompt):
            with self.assertRaisesRegex(MigrationError, "terminal"):
                archive_reader.read_archive_database(Path("private-backup"), "phone")
        build.assert_not_called()
        prompt.assert_not_called()

    def test_reads_database_bytes_only_on_child_pipe(self):
        path = Path("private-backup")
        db = b"SQLite format 3\0private SQLite rows"
        phrase = "  œ🚀  ".encode()
        result = subprocess.CompletedProcess([], 0, stdout=bytes([17]) + db)
        with (patch.object(archive_reader, "has_interactive_input", return_value=True),
              patch.object(archive_reader, "build_verifier", return_value="reader") as build,
              patch.object(archive_reader, "read_hidden_passphrase", return_value=phrase) as prompt,
              patch.object(subprocess, "run", return_value=result) as run,
              contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err):
            self.assertEqual(archive_reader.read_archive_database(path, "phone"), (17, db))
        build.assert_called_once_with("migration_archive_db")
        self.assertIn("phone", prompt.call_args.args[0])
        run.assert_called_once_with(["reader", path], input=phrase, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, check=False)
        self.assertEqual(out.getvalue() + err.getvalue(), "")

    def test_sanitizes_errors_and_refuses_insecure_passphrase_fallback(self):
        path = Path("private-backup")
        for cause in (EOFError("private"), getpass.GetPassWarning("private"), KeyboardInterrupt()):
            with (self.subTest(cause=type(cause).__name__),
                  patch.object(archive_reader, "has_interactive_input", return_value=True),
                  patch.object(archive_reader, "build_verifier", return_value="reader"),
                  patch.object(archive_reader, "read_hidden_passphrase", side_effect=cause),
                  patch.object(subprocess, "run") as run):
                with self.assertRaises(MigrationError) as failure:
                    archive_reader.read_archive_database(path, "phone")
                self.assertNotIn("private", str(failure.exception))
                run.assert_not_called()

    def test_failure_hides_the_child_command_and_discards_partial_output(self):
        with (patch.object(archive_reader, "has_interactive_input", return_value=True),
              patch.object(archive_reader, "build_verifier", return_value="reader"),
              patch.object(archive_reader, "read_hidden_passphrase", return_value=b"private passphrase"),
              patch.object(subprocess, "run", return_value=subprocess.CompletedProcess(
                  ["reader", "private path"], 1, stdout=b"private SQLite rows"))):
            with self.assertRaisesRegex(MigrationError, "file and passphrase") as failure:
                archive_reader.read_archive_database(Path("private path"), "phone")
        self.assertNotIn("private", str(failure.exception))

    def test_missing_or_unknown_reader_schema_is_rejected(self):
        with (patch.object(archive_reader, "has_interactive_input", return_value=True),
              patch.object(archive_reader, "build_verifier", return_value="reader"),
              patch.object(archive_reader, "read_hidden_passphrase", return_value=b"private passphrase"),
              patch.object(subprocess, "run") as run):
            for output in (b"", b"SQLite format 3", bytes([18]) + b"private SQLite rows"):
                run.return_value = subprocess.CompletedProcess([], 0, stdout=output)
                with self.assertRaisesRegex(MigrationError, "schema") as failure:
                    archive_reader.read_archive_database(Path("private path"), "phone")
                self.assertNotIn("private", str(failure.exception))


if __name__ == "__main__":
    unittest.main()
