"""Read an authenticated v1 backup database into the migration process."""

import getpass
import subprocess

from legacy_source import MigrationError
from verify_backup_identity import build_verifier, has_interactive_input, read_hidden_passphrase


def read_archive_database(path, origin):
    if not has_interactive_input():
        raise MigrationError(f"{origin}: enter the backup passphrase in an interactive terminal")
    try:
        executable = build_verifier("migration_archive_db")
    except (OSError, ValueError, subprocess.SubprocessError, KeyboardInterrupt):
        raise MigrationError("could not build the archive reader with the offline Cargo toolchain") from None
    try:
        phrase = read_hidden_passphrase(f"Backup passphrase for {origin}: ")
        result = subprocess.run([executable, path], input=phrase, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, check=False)
        result.check_returncode()
    except (EOFError, OSError, ValueError, getpass.GetPassWarning, subprocess.SubprocessError, KeyboardInterrupt):
        raise MigrationError(f"{origin}: could not open the encrypted schema-16 or schema-17 backup; check the file and passphrase") from None
    if not result.stdout or result.stdout[0] not in (16, 17):
        raise MigrationError(f"{origin}: missing or unsupported authenticated archive schema")
    return result.stdout[0], memoryview(result.stdout)[1:]
