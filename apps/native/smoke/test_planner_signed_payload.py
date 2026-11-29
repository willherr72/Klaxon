import tempfile
import unittest
import zipfile
from pathlib import Path

from planner_signed_payload import compare_payload


class PlannerPayloadTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.original = Path(temp.name, "unsigned.apk")
        self.output = Path(temp.name, "signed.apk")
        self.entries = {"AndroidManifest.xml": b"manifest", "classes.dex": b"code",
                        "META-INF/services/example": b"metadata", "lib/arm64-v8a/sample.so": b"native"}
        self.write(self.original, self.entries)

    @staticmethod
    def write(path, entries, compression=zipfile.ZIP_STORED):
        with zipfile.ZipFile(path, "w", compression=compression) as archive:
            for name, data in entries.items():
                archive.writestr(name, data)

    def test_all_entries_match(self):
        self.write(self.output, dict(reversed(self.entries.items())))
        compare_payload(self.original, self.output)

    def test_modified_missing_added_or_recompressed_content_is_rejected(self):
        for name in self.entries:
            with self.subTest(name=name):
                self.write(self.output, {**self.entries, name: b"x" * len(self.entries[name])})
                with self.assertRaises(ValueError):
                    compare_payload(self.original, self.output)
        for entries in [{**self.entries, "META-INF/unreviewed": b"extra"}, {"AndroidManifest.xml": b"manifest"}]:
            self.write(self.output, entries)
            with self.assertRaises(ValueError):
                compare_payload(self.original, self.output)
        self.write(self.output, self.entries, zipfile.ZIP_DEFLATED)
        with self.assertRaises(ValueError):
            compare_payload(self.original, self.output)


if __name__ == "__main__":
    unittest.main()
