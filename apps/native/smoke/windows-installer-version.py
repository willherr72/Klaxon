"""Run NSIS preinstall version and deployment decisions against synthetic inputs."""
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import uuid4


def main():
    nsis = Path(os.environ["LOCALAPPDATA"]) / "tauri" / "NSIS"
    plugins = nsis / "Plugins/x86-unicode/additional"
    hook = Path(__file__).resolve().parents[1] / "windows-pinned-installer.nsh"
    with tempfile.TemporaryDirectory(prefix="klaxon-nsis-version-") as scratch:
        directory = Path(scratch)
        script = directory / "check.nsi"
        script.write_text(
            rf'''Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Klaxon synthetic version check"
OutFile "check.exe"
!addplugindir "{plugins}"
!include LogicLib.nsh
!include FileFunc.nsh
!define KLAXON_PLANNER_PIN "https://synthetic-west.convex.cloud"
!include "{hook}"
; Exercise the destination guard against an unused registry key and temporary files.
!define UNINSTKEY "Software\KlaxonSynthetic-{uuid4()}"
!define ALLOWDOWNGRADES "false"
!define VERSION "1.2.0"
!define PRODUCTNAME "Klaxon synthetic version check"
Section
  ${{GetParameters}} $R1
  ${{GetOptions}} $R1 "/deployment=" $R0
  ${{If}} $R0 != ""
    StrCpy $R0 "https://$R0.convex.cloud"
  ${{EndIf}}
  !insertmacro CheckPlannerOrigin
  !undef KLAXON_PLANNER_PIN
  ${{GetOptions}} $R1 "/folder=" $R0
  ${{If}} $R0 != ""
    StrCpy $INSTDIR "$EXEDIR\Klaxon Planner"
    ${{If}} $R0 == "legacy"
      StrCpy $INSTDIR "$EXEDIR\Klaxon"
    ${{EndIf}}
    !insertmacro NSIS_HOOK_PREINSTALL
    FileOpen $R2 "$INSTDIR\planner-proof" w
    FileClose $R2
    SetErrorLevel 0
    Quit
  ${{EndIf}}
  ${{GetOptions}} $R1 "/installed=" $R0
  !insertmacro CheckPinnedInstallVersion
  SetErrorLevel 0
SectionEnd
''', encoding="utf-8-sig")
        env = dict(os.environ, TEMP=scratch, TMP=scratch)
        subprocess.run([nsis / "makensis.exe", "/V2", script], cwd=directory, env=env,
                       check=True, timeout=60)
        cases = [("", 0), ("1.1.99", 0), ("1.2.0-beta.1", 0),
                 ("1.2.0", 0), ("1.2.1", 2), ("1.10.0", 2)]
        for installed, expected in cases:
            result = subprocess.run([directory / "check.exe", f"/installed={installed}", "/deployment="],
                                    cwd=directory, env=env, timeout=30)
            if result.returncode != expected:
                raise RuntimeError(f"Installed {installed!r}: expected {expected}, got {result.returncode}")
        for deployment, expected in [("synthetic-west", 0), ("synthetic-east", 3)]:
            result = subprocess.run([directory / "check.exe", "/installed=1.2.0", f"/deployment={deployment}"],
                                    cwd=directory, env=env, timeout=30)
            if result.returncode != expected:
                raise RuntimeError(f"Installed deployment {deployment!r}: expected {expected}, got {result.returncode}")
        legacy = directory / "Klaxon"
        planner = directory / "Klaxon Planner"
        legacy.mkdir()
        planner.mkdir()
        sentinel = b"synthetic installed v1"
        def check_folder(folder, accepted):
            result = subprocess.run([directory / "check.exe", "/folder=" + ("planner" if accepted else "legacy")],
                                    cwd=directory, env=env, timeout=30)
            if (result.returncode == 0) != accepted or (folder / "planner-proof").exists() != accepted:
                raise RuntimeError(f"Unexpected preinstall destination decision for {folder.name!r}: "
                                   f"exit {result.returncode}, copied {(folder / 'planner-proof').exists()}")
        check_folder(planner, True)
        for filenames in [("klaxon.exe", "uninstall.exe"), ("klaxon.exe",), ("uninstall.exe",)]:
            for name in filenames:
                (legacy / name).write_bytes(sentinel)
            check_folder(legacy, False)
            if {p.name: p.read_bytes() for p in legacy.iterdir()} != dict.fromkeys(filenames, sentinel):
                raise RuntimeError(f"Preinstall changed the v1 fixture containing {filenames}")
            for name in filenames:
                (legacy / name).unlink()
        print(f"Passed {len(cases)} NSIS version decisions, same/cross-origin maintenance and foreign-folder protection")


if __name__ == "__main__":
    main()
