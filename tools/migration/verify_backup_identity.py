"""Compare a backup with an explicit identity file at an owner's local terminal."""

import argparse
import getpass
import json
import os
import subprocess
import sys
import warnings
from pathlib import Path


EXAMPLE = "verify_backup_identity"
MANIFEST = Path(__file__).resolve().parents[2] / "src-tauri" / "Cargo.toml"


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(1, "Supply --archive PATH and --identity PATH. Use --help for usage.\n")


def has_interactive_input():
    if sys.stdin is None or not sys.stdin.isatty():
        return False
    if os.name != "nt":
        return True

    # On Windows, isatty() also accepts NUL. Check for a real console handle.
    import ctypes
    import msvcrt
    from ctypes import wintypes

    if sys.stdin is not sys.__stdin__:
        return False
    handle = wintypes.HANDLE(msvcrt.get_osfhandle(sys.stdin.fileno()))
    mode = wintypes.DWORD()
    return bool(ctypes.windll.kernel32.GetConsoleMode(handle, ctypes.byref(mode)))


def build_verifier(example=EXAMPLE):
    result = subprocess.run(
        ["cargo", "build", "--offline", "--locked", "--manifest-path", str(MANIFEST),
         "--example", example, "--message-format=json"],
        cwd=MANIFEST.parent, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
    )
    for line in result.stdout.splitlines():
        message = json.loads(line)
        if not isinstance(message, dict) or message.get("reason") != "compiler-artifact":
            continue
        target = message.get("target", {})
        executable = message.get("executable")
        if (isinstance(target, dict) and target.get("kind") == ["example"]
                and target.get("name") == example and isinstance(executable, str)
                and Path(executable).is_file()):
            return executable
    raise ValueError("Missing example executable")


def read_hidden_passphrase(prompt):
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        passphrase = getpass.getpass(prompt)
    if os.name == "nt":
        # getwch() delivers non-BMP characters as pairs of UTF-16 code units.
        passphrase = passphrase.encode("utf-16-le", "surrogatepass").decode("utf-16-le")
    return passphrase.encode("utf-8")


def main(argv=None):
    parser = ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--archive", required=True, type=Path, help="encrypted Klaxon backup")
    parser.add_argument("--identity", required=True, type=Path, help="saved Klaxon identity file")
    args = parser.parse_args(argv)

    if not has_interactive_input():
        print("Run this command in an interactive terminal.", file=sys.stderr)
        return 1
    try:
        inputs_exist = args.archive.is_file() and args.identity.is_file()
    except OSError:
        inputs_exist = False
    if not inputs_exist:
        print("Check that both named inputs are existing files.", file=sys.stderr)
        return 1

    try:
        executable = build_verifier()
    except (OSError, ValueError, subprocess.SubprocessError, KeyboardInterrupt):
        print("Could not build the verifier with the local offline Cargo toolchain.", file=sys.stderr)
        return 1

    try:
        passphrase = read_hidden_passphrase("Backup passphrase: ")
        result = subprocess.run(
            [executable, args.archive, args.identity], input=passphrase,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (EOFError, OSError, ValueError, KeyboardInterrupt, getpass.GetPassWarning,
            subprocess.SubprocessError):
        print("Could not read the passphrase securely or run the verifier.", file=sys.stderr)
        return 1

    if result.returncode == 0:
        print("The backup and the supplied identity match.")
        return 0
    if result.returncode == 2:
        print("The backup contains a different identity from the supplied file.")
        return 2
    print("Could not verify the backup and supplied identity. Check the files and passphrase.",
          file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
