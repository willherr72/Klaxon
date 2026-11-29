"""Check the ABI and 16 KiB ELF load alignment of a built planner APK."""

import argparse
import re
import struct
from zipfile import ZipFile


PAGE_SIZE = 16_384
PLANNER_LIBRARY = "lib/arm64-v8a/libklaxon_v2_lib.so"


def check_library(name, stream):
    if not name.startswith("lib/arm64-v8a/"):
        raise ValueError(f"Unexpected ABI directory: {name}")
    # ELF64 little endian, ET_DYN, EM_AARCH64.
    data = stream.read(64)
    if len(data) != 64 or data[:6] != b"\x7fELF\x02\x01" or struct.unpack_from("<HH", data, 16) != (3, 183):
        raise ValueError(f"Expected an AArch64 shared library: {name}")
    table, = struct.unpack_from("<Q", data, 32)
    stride, count = struct.unpack_from("<HH", data, 54)
    header = struct.Struct("<IIQQQQQQ")
    if stride != header.size:
        raise ValueError(f"Invalid ELF program header table: {name}")
    stream.seek(table)
    loads = 0
    for index in range(count):
        entry = stream.read(stride)
        if len(entry) != stride:
            raise ValueError(f"Truncated ELF program header table: {name}")
        kind, _, offset, address, _, _, _, alignment = header.unpack(entry)
        if kind == 1:  # PT_LOAD
            if alignment < PAGE_SIZE or (offset - address) % PAGE_SIZE:
                raise ValueError(f"{name}: segment {index} cannot load on 16 KiB pages (alignment {alignment})")
            loads += 1
    if not loads:
        raise ValueError(f"No loadable segments: {name}")
    print(f"{name}: AArch64, {loads} loadable segments aligned for 16 KiB pages")


def check_owner_pin(library, origin):
    match = re.fullmatch(r"https://([a-z0-9]+(?:-[a-z0-9]+)*)\.convex\.cloud", origin)
    if not match or len(match[1]) > 63:
        raise ValueError("Expected a canonical Convex deployment origin")
    https = origin.encode("ascii")
    wss = https.replace(b"https:", b"wss:", 1)
    if b"__KLAXON_NATIVE_OWNER_SESSION__" not in library or https + b"/api/mutation" not in library:
        raise ValueError("Missing the owner bridge or its pinned mutation endpoint")
    deployments = set(re.findall(rb"(?:https?|wss?)://[a-z0-9-]+\.convex\.cloud", library, re.I))
    if deployments != {https, wss}:
        raise ValueError("Unexpected compiled Convex deployment")
    policy = b"connect-src ipc: http://ipc.localhost " + https + b" " + wss
    if policy not in library or re.search(re.escape(policy) + rb"(?:[.:/?#@]|[ \t\r\n]+[^\s;\x00])", library):
        raise ValueError("Missing or extended owner connection policy")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk")
    parser.add_argument("--owner-origin", help="also check for the owner bridge and the compiled HTTPS/WSS policy")
    args = parser.parse_args()
    with ZipFile(args.apk) as archive:
        libraries = [name for name in archive.namelist() if name.startswith("lib/") and name.endswith(".so")]
        if PLANNER_LIBRARY not in libraries:
            raise ValueError(f"APK is missing {PLANNER_LIBRARY}")
        for name in libraries:
            with archive.open(name) as stream:
                check_library(name, stream)
        if args.owner_origin is not None:
            check_owner_pin(archive.read(PLANNER_LIBRARY), args.owner_origin)


if __name__ == "__main__":
    main()
