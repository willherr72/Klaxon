import io
from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from unsigned_apk import verify_unsigned_apk


class UnsignedApkTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.apk = Path(directory.name) / "sample.apk"

    def create_apk(self, extra=None):
        with zipfile.ZipFile(self.apk, "w") as archive:
            archive.writestr("AndroidManifest.xml", b"synthetic manifest")
            archive.writestr("classes.dex", b"synthetic payload")
            archive.writestr("META-INF/services/fixture", b"metadata")
            if extra:
                archive.writestr(extra, b"fixture signature entry")

    def test_unsigned_archive(self):
        self.create_apk()
        verify_unsigned_apk(self.apk)

    def test_jar_signature_entries(self):
        for name in ("META-INF/CERT.SF", "META-INF/CERT.RSA", "meta-inf/signer.dsa",
                     "META-INF/composer.EC", "META-INF/SIG-CUSTOM"):
            with self.subTest(name=name):
                self.create_apk(name)
                with self.assertRaisesRegex(ValueError, "JAR signature"):
                    verify_unsigned_apk(self.apk)

    def test_apk_signing_block(self):
        self.create_apk()
        data = self.apk.read_bytes()
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            central = archive.start_dir
        size = struct.pack("<Q", 24)
        block = size + size + b"APK Sig Block 42"
        modified = bytearray(data[:central] + block + data[central:])
        struct.pack_into("<I", modified, len(modified) - 6, central + len(block))
        self.apk.write_bytes(modified)
        with self.assertRaisesRegex(ValueError, "APK Signing Block"):
            verify_unsigned_apk(self.apk)

    def test_bad_crc_and_truncation(self):
        self.create_apk()
        data = self.apk.read_bytes()
        for broken in (data.replace(b"synthetic payload", b"corrupted payload"), data[:-20]):
            self.apk.write_bytes(broken)
            with self.assertRaises((ValueError, zipfile.BadZipFile)):
                verify_unsigned_apk(self.apk)

    def test_non_apk_zip_is_rejected(self):
        with zipfile.ZipFile(self.apk, "w") as archive:
            archive.writestr("other", b"synthetic ZIP")
        with self.assertRaisesRegex(ValueError, "AndroidManifest"):
            verify_unsigned_apk(self.apk)
