"""Check the input archive before the release job signs its APK."""

import argparse
from pathlib import Path
import re
import zipfile


def verify_unsigned_apk(path):
    with Path(path).open("rb") as stream, zipfile.ZipFile(stream) as archive:
        entries = archive.namelist()
        if "AndroidManifest.xml" not in entries:
            raise ValueError("Missing AndroidManifest.xml")
        if len(set(entries)) != len(entries):
            raise ValueError("Duplicate APK archive entry")
        if any(re.fullmatch(r"META-INF/(?:[^/]+\.(?:SF|RSA|DSA|EC)|SIG-[^/]*)", name, re.I)
               for name in entries):
            raise ValueError("Input contains JAR signature material")
        # APK Signature Schemes v2 and v3 store a block immediately before the
        # central directory. It is outside the ZIP entries covered by testzip.
        if archive.start_dir >= 16:
            stream.seek(archive.start_dir - 16)
            if stream.read(16) == b"APK Sig Block 42":
                raise ValueError("Input contains an APK Signing Block")
        if archive.testzip() is not None:
            raise ValueError("APK entry failed its CRC or local header check")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    args = parser.parse_args()
    try:
        verify_unsigned_apk(args.apk)
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile) as error:
        parser.exit(1, f"Unsigned APK check failed: {error}\n")
