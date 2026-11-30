"""Check the walkthrough's Windows shell isolation without opening a dialog."""

import ctypes
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import uuid


def current_user_hive():
    # KeyNameInformation for the root itself. Never enumerate or open history.
    root = ctypes.c_void_p()
    registry = ctypes.windll.advapi32
    status = registry.RegOpenCurrentUser(1, ctypes.byref(root))  # KEY_QUERY_VALUE
    if status:
        raise ctypes.WinError(status)
    try:
        buffer = ctypes.create_string_buffer(4096)
        used = ctypes.c_ulong()
        status = ctypes.windll.ntdll.NtQueryKey(
            root, 3, buffer, len(buffer), ctypes.byref(used)
        )
        if status:
            raise OSError(f"NtQueryKey failed ({status:#x})")
        return hashlib.sha256(buffer.raw[:used.value]).hexdigest()
    finally:
        registry.RegCloseKey(root)


def probe(root, parent_hive):
    folders = {
        "Downloads": "374DE290-123F-4565-9164-39C4925E467B",
        "Documents": "FDD39AD0-238F-46AF-ADB4-6C85480369C7",
        "Recent": "AE50C081-EBD2-438A-8655-8A092E34987A",
        "Profile": "5E6C858F-0E22-4760-9AFE-EA3317B67173",
    }
    for name, guid in folders.items():
        address = ctypes.c_void_p()
        # KF_FLAG_DONT_VERIFY resolves the name without visiting the folder.
        status = ctypes.windll.shell32.SHGetKnownFolderPath(
            uuid.UUID(guid).bytes_le, 0x4000, None, ctypes.byref(address)
        )
        if status:
            raise OSError(f"SHGetKnownFolderPath({name}) failed ({status:#x})")
        try:
            path = Path(ctypes.wstring_at(address))
            print(f"{name} resolves {'inside' if path.is_relative_to(root) else 'outside'} scratch")
        finally:
            ctypes.windll.ole32.CoTaskMemFree(address)
    shared = current_user_hive() == parent_hive
    print(f"HKEY_CURRENT_USER root is {'shared with' if shared else 'different from'} the parent")


if __name__ == "__main__":
    if len(sys.argv) == 3:
        probe(Path(sys.argv[1]), sys.argv[2])
    else:
        with tempfile.TemporaryDirectory(prefix="klaxon-save-isolation-") as work:
            scratch = Path(work).resolve()
            folders = dict(USERPROFILE=scratch, APPDATA=scratch / "AppData/Roaming",
                           LOCALAPPDATA=scratch / "AppData/Local", TMP=scratch / "Temp",
                           TEMP=scratch / "Temp")
            for path in folders.values():
                path.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                [sys.executable, "-I", "-B", str(Path(__file__).resolve()), str(scratch), current_user_hive()],
                env={**os.environ, **{name: str(path) for name, path in folders.items()}},
                cwd=scratch, check=True,
            )
        assert not scratch.exists()
        print("Scratch removed")
