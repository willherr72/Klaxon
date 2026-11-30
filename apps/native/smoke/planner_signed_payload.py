"""Compare every ZIP payload entry across Planner's API 26+ v2/v3 signing step."""

import argparse
import zipfile
from pathlib import Path


def compare_payload(unsigned, signed):
    with zipfile.ZipFile(unsigned) as original, zipfile.ZipFile(signed) as final:
        names = set(original.namelist())
        if (len(names) != len(original.infolist()) or len(names) != len(final.infolist())
                or names != set(final.namelist()) or "AndroidManifest.xml" not in names):
            raise ValueError("APK payload entry set changed or contains duplicate names")
        for before in original.infolist():
            after = final.getinfo(before.filename)
            if before.file_size != after.file_size or before.compress_type != after.compress_type:
                raise ValueError(f"APK entry length or storage method changed: {before.filename}")
            with original.open(before) as left, final.open(after) as right:
                while True:
                    data = left.read(1024 * 1024)
                    if data != right.read(1024 * 1024):
                        raise ValueError(f"APK payload changed: {before.filename}")
                    if not data:
                        break


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("unsigned", type=Path)
    parser.add_argument("signed", type=Path)
    args = parser.parse_args()
    try:
        compare_payload(args.unsigned, args.signed)
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as error:
        parser.exit(1, f"Planner payload check failed: {error}\n")
