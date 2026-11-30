"""Install the pinned Windows loopback test backend from its official release ZIP."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


PIN = json.loads(Path(__file__).with_name("windows-provider.json").read_text(encoding="utf-8"))
EXE = "convex-local-backend.exe"
URL = (f"https://github.com/convex/convex-backend/releases/download/{PIN['version']}/"
       "convex-local-backend-x86_64-pc-windows-msvc.zip")


def verify(binary):
    if binary.stat().st_size != PIN["size"]:
        raise ValueError("Unexpected size for the Windows Convex executable")
    digest = hashlib.sha256()
    with binary.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != PIN["sha256"]:
        raise ValueError("Windows Convex executable does not match the pinned build")


def prepare(archive):
    directory = Path(os.environ["LOCALAPPDATA"]) / "convex" / "binaries" / PIN["version"]
    directory.mkdir(parents=True, exist_ok=True)
    binary = directory / EXE
    if binary.exists():
        verify(binary)
        return
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        stage = Path(temp)
        if archive is None:
            archive = stage / "download.zip"
            with urlopen(URL, timeout=90) as response, archive.open("xb") as output:
                shutil.copyfileobj(response, output)
        with ZipFile(archive) as release:
            member = release.getinfo(EXE)
            if member.file_size != PIN["size"]:
                raise ValueError("Unexpected size for the Windows Convex executable")
            with release.open(member) as source, (stage / EXE).open("xb") as output:
                shutil.copyfileobj(source, output)
        verify(stage / EXE)
        (stage / EXE).rename(binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="use an already downloaded release ZIP offline")
    prepare(parser.parse_args().archive)
