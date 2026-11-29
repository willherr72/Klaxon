"""Offline checks of NSIS installer inspection."""
import hashlib
from pathlib import Path
import runpy
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import patch


inspector = runpy.run_path(str(Path(__file__).with_name("windows-development-installer.py")))
verify_protocol = inspector["verify_protocol"]
CANDIDATE = "klaxon-v2-synthetic-west"
EMPTY = """  ; Register deep links
  ; Create uninstaller
  ; Delete deep links
  ; Delete uninstaller"""
REGISTERED = r'''  ; Register deep links
    WriteRegStr SHCTX "Software\Classes\klaxon-v2-synthetic-west" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\klaxon-v2-synthetic-west" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\klaxon-v2-synthetic-west\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\klaxon-v2-synthetic-west\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  ; Create uninstaller
  ; Delete deep links
    ReadRegStr $R7 SHCTX "Software\Classes\klaxon-v2-synthetic-west\shell\open\command" ""
    ${If} $R7 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\klaxon-v2-synthetic-west"
    ${EndIf}
  ; Delete uninstaller'''


class WindowsInstallerProtocol(unittest.TestCase):
    def test_side_by_side_requires_an_owner_pin(self):
        with self.assertRaisesRegex(ValueError, "requires an owner origin"):
            inspector["verify"](side_by_side=True)

    def test_side_by_side_uses_its_own_deployment_scheme(self):
        stable = CANDIDATE.replace("klaxon-v2-", "klaxon-planner-")
        verify_protocol(REGISTERED.replace(CANDIDATE, stable), stable)
        with self.assertRaises(ValueError):
            verify_protocol(REGISTERED, stable)

    def test_candidate_and_existing_development_policies(self):
        verify_protocol(REGISTERED, CANDIDATE)
        verify_protocol(REGISTERED.replace(CANDIDATE, "klaxon-dev"), "klaxon-dev")
        verify_protocol(EMPTY, None)

    def test_candidate_requires_its_own_scheme_and_one_quoted_uri(self):
        for script in [EMPTY, REGISTERED.replace(CANDIDATE, "klaxon-dev"),
                       REGISTERED.replace(CANDIDATE, "klaxon-v2-synthetic-east"),
                       REGISTERED.replace(r'$\"%1$\"', '%1'),
                       REGISTERED.replace(r'$\"%1$\"', r'$\"%1$\" $\"%2$\"'),
                       REGISTERED.replace("WriteRegStr SHCTX", "WriteRegStr HKLM"),
                       REGISTERED.replace("${If} $R7 ==", "${If} $R7 !=")]:
            with self.subTest(script=script), self.assertRaises(ValueError):
                verify_protocol(script, CANDIDATE)

    def test_rejects_an_extra_scheme_in_or_outside_the_registration(self):
        foreign = r'WriteRegStr SHCTX "Software\Classes\klaxon-dev" "URL Protocol" ""'
        for script in [REGISTERED.replace("  ; Create uninstaller", foreign + "\n  ; Create uninstaller"),
                       REGISTERED + "\n" + foreign,
                       REGISTERED + "\n" + r'DeleteRegKey HKCU "Software\Classes\foreign"',
                       REGISTERED + "\n" + r'DeleteRegKey HKCR "foreign"']:
            with self.subTest(script=script), self.assertRaises(ValueError):
                verify_protocol(script, CANDIDATE)

    def test_pinned_development_keeps_protocol_registry_untouched(self):
        with self.assertRaises(ValueError):
            verify_protocol(REGISTERED, None)


class WindowsInstallerFingerprint(unittest.TestCase):
    def test_replacement_during_extraction_rejects_the_report(self):
        with tempfile.TemporaryDirectory() as directory:
            rust = Path(directory)
            build = rust / "target/windows-development/cargo/debug"
            installer = build / "bundle/nsis/Klaxon v2 Development_0.1.0_x64-setup.exe"
            installer.parent.mkdir(parents=True)
            script = build / "nsis/x64/installer.nsi"
            script.parent.mkdir(parents=True)
            binary = build / (inspector["BINARY_STEM"] + ".exe")
            (rust / "tauri.conf.json").write_text('{"version":"0.1.0"}', encoding="utf-8")
            definitions = {
                "PRODUCTNAME": inspector["PRODUCT"], "VERSION": "0.1.0",
                "MAINBINARYNAME": binary.stem, "MAINBINARYSRCPATH": str(binary),
                "BUNDLEID": inspector["IDENTIFIER"], "ARCH": "x64", "INSTALLMODE": "currentUser",
                "INSTALLWEBVIEW2MODE": "", "WEBVIEW2BOOTSTRAPPERPATH": "", "WEBVIEW2INSTALLERPATH": "",
                "MINIMUMWEBVIEW2VERSION": "", "UNINSTALLERSIGNCOMMAND": "",
                "UNINSTKEY": r"Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}",
                "MANUFACTURER": "klaxon", "MANUKEY": r"Software\${MANUFACTURER}",
                "MANUPRODUCTKEY": r"${MANUKEY}\${PRODUCTNAME}",
            }
            script.write_text("\n".join([
                *(f'!define {key} "{value}"' for key, value in definitions.items()),
                REGISTERED.replace(CANDIDATE, "klaxon-dev"), "Section Install",
                'File "${MAINBINARYSRCPATH}"', r'WriteUninstaller "$INSTDIR\uninstall.exe"', "SectionEnd",
            ]), encoding="utf-8")
            pe = bytearray(256)
            struct.pack_into("<I", pe, 0x3c, 0x40)
            struct.pack_into("<4sH", pe, 0x40, b"PE\0\0", 0x8664)
            struct.pack_into("<H", pe, 0x40 + 24, 0x20b)
            original = bytes(pe) + b"__TAURI_BUNDLE_TYPE_VAR_UNK" + inspector["IDENTIFIER"].encode()
            binary.write_bytes(original)
            packaged = original.replace(b"VAR_UNK", b"VAR_NSS")
            initial = bytes(pe) + b"first"
            replacement = installer.with_suffix(".tmp")
            replacement.write_bytes(bytes(pe) + b"later")
            installer.write_bytes(initial)
            entries = [binary.name] + ["$PLUGINSDIR\\" + name for name in
                                       ("System.dll", "nsDialogs.dll", "nsis_tauri_utils.dll", "StartMenu.dll", "modern-wizard.bmp")]

            def extract(args, **kwargs):
                if args[1] == "l":
                    return "\n".join("Path = " + entry for entry in entries)
                self.assertEqual(args[1], "x")
                if replace_during_extraction:
                    replacement.replace(installer)
                return packaged

            with patch.object(subprocess, "check_output", side_effect=extract):
                replace_during_extraction = False
                report = inspector["verify"](rust=rust)
                self.assertEqual(report["installerSha256"], hashlib.sha256(initial).hexdigest())
                self.assertEqual(report["packagedExeSha256"], hashlib.sha256(packaged).hexdigest())
                retained = rust / "retained" / installer.name
                retained.parent.mkdir()
                retained.write_bytes(initial)
                selected = inspector["verify"](rust=rust, retained_installer=retained)
                self.assertTrue(retained.samefile(selected["installer"]))
                self.assertEqual(selected["installerSha256"], report["installerSha256"])
                retained.write_bytes(replacement.read_bytes())
                with self.assertRaisesRegex(ValueError, "Retained installer"):
                    inspector["verify"](rust=rust, retained_installer=retained)
                renamed = retained.with_name("other.exe")
                renamed.write_bytes(initial)
                with self.assertRaisesRegex(ValueError, "Retained installer"):
                    inspector["verify"](rust=rust, retained_installer=renamed)
                replace_during_extraction = True
                with self.assertRaisesRegex(ValueError, "Installer changed during inspection"):
                    inspector["verify"](rust=rust)


if __name__ == "__main__":
    unittest.main()
