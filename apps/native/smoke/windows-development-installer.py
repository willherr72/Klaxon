"""Inspect a Windows Development, owner candidate or side-by-side Planner NSIS archive."""
import argparse
import hashlib
import json
import re
import struct
import subprocess
from pathlib import Path


RUST = Path(__file__).resolve().parents[1] / "src-tauri"
PRODUCT = "Klaxon v2 Development"
BINARY_STEM = "klaxon-v2-development"
IDENTIFIER = "dev.klaxon.v2.development"


def commands(script, start, end):
    lines = script.splitlines()
    first = lines.index(start) + 1
    return [line.strip() for line in lines[first:lines.index(end, first)] if line.strip()]


def verify_protocol(script, expected_scheme):
    registry_reference = re.compile(r"Software\\Classes\\|URL Protocol|\b(?:HKCR|HKEY_CLASSES_ROOT)\b", re.IGNORECASE)
    references = [line.strip() for line in script.splitlines() if registry_reference.search(line)]
    install = commands(script, "  ; Register deep links", "  ; Create uninstaller")
    uninstall = commands(script, "  ; Delete deep links", "  ; Delete uninstaller")
    if expected_scheme is None:
        if references or install or uninstall:
            raise ValueError("Pinned Development installer must not modify URL registrations")
        return
    scheme = rf'"Software\Classes\{expected_scheme}'
    command = r'"$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""'
    key = scheme + r'\shell\open\command"'
    if install != [
        f'WriteRegStr SHCTX {scheme}" "URL Protocol" ""',
        f'WriteRegStr SHCTX {scheme}" "" "URL:${{BUNDLEID}} protocol"',
        f'WriteRegStr SHCTX {scheme}\\DefaultIcon" "" ' + r'"$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"',
        f'WriteRegStr SHCTX {key} "" {command}',
    ]:
        raise ValueError(f"Unexpected URL registration: {install}")
    if uninstall != [
        f'ReadRegStr $R7 SHCTX {key} ""',
        "${If} $R7 == " + command,
        f'DeleteRegKey SHCTX {scheme}"',
        "${EndIf}",
    ]:
        raise ValueError(f"Unexpected URL removal or ownership check: {uninstall}")
    if references != [line for line in install + uninstall if scheme in line]:
        raise ValueError("Unexpected protocol registry access outside the checked operations")


def verify_unsigned(pe, *, x64=False):
    header = struct.unpack_from("<I", pe, 0x3c)[0]
    if pe[header:header + 4] != b"PE\0\0":
        raise ValueError("Invalid PE signature")
    optional = header + 24
    magic = struct.unpack_from("<H", pe, optional)[0]
    if x64 and (struct.unpack_from("<H", pe, header + 4)[0] != 0x8664 or magic != 0x20b):
        raise ValueError("Expected the packaged planner to be an x64 PE32+ executable")
    directories = {0x10b: 96, 0x20b: 112}[magic]
    if struct.unpack_from("<II", pe, optional + directories + 4 * 8) != (0, 0):
        raise ValueError("Expected a PE with an empty Authenticode certificate table")


def verify_pinned_maintenance(script, hook):
    owner = commands(hook, "!macro RequirePinnedInstallOwner", "!macroend")
    if (owner[:2] != [
        'ReadRegStr $R0 SHCTX "${UNINSTKEY}" "UninstallString"',
        r"""${If} $R0 != '$\"$INSTDIR\uninstall.exe$\"'""",
    ] or len(owner) != 4 or not owner[2].startswith("Abort ") or owner[3] != "${EndIf}"):
        raise ValueError("Expected a foreign uninstaller path to abort the operation")
    require_owner = "!insertmacro RequirePinnedInstallOwner"
    # The maintenance page's "Uninstall before installing" removes the registration and leaves uninstall.exe behind.
    # The install that follows is accepted only if that uninstaller was registered to this folder when setup opened.
    noted = r"""$PlannerUninstallerAtStart != '$\"$INSTDIR\uninstall.exe$\"'"""
    folder = commands(hook, "!macro RequirePinnedInstallFolder", "!macroend")
    if (folder[:3] != [*owner[:2], "${AndIf} " + noted] or len(folder) != 5
            or not folder[3].startswith("Abort ") or folder[4] != "${EndIf}"):
        raise ValueError("Expected an uninstaller that was never this product's to abort the installation")
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon Planner"
    if ("!define MUI_CUSTOMFUNCTION_GUIINIT NotePlannerInstall" not in hook.splitlines() or
        [line for line in commands(hook, "Function NotePlannerInstall", "FunctionEnd") if not line.startswith(";")] != [
            "!ifdef KLAXON_PLANNER_PIN",
            f'ReadRegStr $PlannerUninstallerAtStart HKCU "{key}" "UninstallString"',
            "Call CheckInstalledPlannerOrigin",
            "!else", 'StrCpy $PlannerUninstallerAtStart ""', "!endif",
        ] or hook.count("$PlannerUninstallerAtStart") != 3):
        raise ValueError("Expected only Klaxon Planner's registered uninstaller to be noted, once, as setup opens")
    if commands(hook, "!macro NSIS_HOOK_PREINSTALL", "!macroend") != [
        r'${If} ${FileExists} "$INSTDIR\klaxon.exe"',
        'Abort "Klaxon is installed in this folder. Choose a separate folder for ${PRODUCTNAME}."',
        "${EndIf}",
        "!ifdef KLAXON_PLANNER_PIN", "Call CheckInstalledPlannerOrigin", "!endif",
        '!if "${ALLOWDOWNGRADES}" == "false"',
        'ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"',
        "!insertmacro CheckPinnedInstallVersion", "!endif",
        r'${If} ${FileExists} "$INSTDIR\uninstall.exe"', "!insertmacro RequirePinnedInstallFolder", "${EndIf}",
    ] or commands(hook, "!macro NSIS_HOOK_PREUNINSTALL", "!macroend") != [require_owner]:
        raise ValueError("Expected version and ownership checks before replacing or removing the application")
    # Starting with Windows is the app's own Run value. Only a real uninstall removes it, and nothing else of the key.
    if commands(hook, "!macro NSIS_HOOK_POSTUNINSTALL", "!macroend") != [
        "${If} $UpdateMode <> 1",
        r'DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${BUNDLEID}"',
        "${EndIf}",
    ] or hook.count(r"CurrentVersion\Run") != 1:
        raise ValueError("Expected the uninstaller to remove only this app's startup entry, and not on an update")
    version_check = commands(hook, "!macro CheckPinnedInstallVersion", "!macroend")
    if (len(version_check) != 8 or version_check[:5] != [
        '${If} $R0 != ""', 'nsis_tauri_utils::SemverCompare "${VERSION}" $R0',
        "Pop $R0", "${If} $R0 == -1", "SetErrorLevel 2",
    ] or not version_check[5].startswith("Abort ") or version_check[6:] != ["${EndIf}", "${EndIf}"]):
        raise ValueError("Expected the install hook to abort when the saved product version is newer")
    install = commands(script, "Section Install", "SectionEnd")
    uninstall = commands(script, "Section Uninstall", "SectionEnd")
    if install.index("!insertmacro NSIS_HOOK_PREINSTALL") >= install.index('File "${MAINBINARYSRCPATH}"'):
        raise ValueError("Expected the ownership check before copying the installer payload")
    if uninstall.index("!insertmacro NSIS_HOOK_PREUNINSTALL") >= uninstall.index(r'Delete "$INSTDIR\${MAINBINARYNAME}.exe"'):
        raise ValueError("Expected the ownership check before removing the application")
    if "!insertmacro NSIS_HOOK_POSTUNINSTALL" not in uninstall:
        raise ValueError("Expected the uninstaller to run the startup entry's removal")
    for operation in (
        r'StrCmp "$R0$R1" "${PRODUCTNAME}${MANUFACTURER}" 0 wix_loop',
        r'ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""',
        r'ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"',
        r'ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"',
        r'nsis_tauri_utils::SemverCompare "${VERSION}" $R0',
        r'WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""',
        r'DeleteRegKey HKCU "${UNINSTKEY}"',
    ):
        if operation not in script:
            raise ValueError(f"Expected per-product maintenance operation: {operation}")
    cleanup = commands(script, "  ${If} $DeleteAppDataCheckboxState = 1", "  ${EndIf}")
    data_paths = [r'RmDir /r "$APPDATA\${BUNDLEID}"', r'RmDir /r "$LOCALAPPDATA\${BUNDLEID}"']
    recursive = [line.strip() for line in uninstall if line.lower().startswith("rmdir /r ")]
    if cleanup[0] != "${AndIf} $UpdateMode <> 1" or recursive != data_paths or cleanup[-2:] != data_paths:
        raise ValueError("Expected only opted-in, non-update cleanup of this application's data")


def verify_owner_downgrade_policy(config, script):
    disabled = config["bundle"]["windows"].get("allowDowngrades") is False
    if not disabled or '!define ALLOWDOWNGRADES "false"' not in script.splitlines():
        raise ValueError("Expected the owner candidate to disable in-place downgrades")
    guard = '!if "${ALLOWDOWNGRADES}" == "false"'
    radio_guard = commands(script, "    " + guard, "    !endif")
    if radio_guard != ["${IfThen} $R0 = -1 ${|} EnableWindow $R3 0 ${|}"]:
        raise ValueError("Expected the interactive downgrade page to disable the keep-installed option")
    early = commands(script, "Section EarlyChecks", "SectionEnd")
    branches = [line for line in early if line.startswith(("!", "${", "Abort", "Goto", "Return"))]
    if branches != [
        guard, "${If} ${Silent}", "${If} $R0 = -1", "${If} $0 <> 0", "${EndIf}",
        "Abort", "${EndIf}", "${EndIf}", "!endif",
    ]:
        raise ValueError("Expected the silent installer to abort on a negative version comparison")


def verify_planner_pin_hook(hook, script):
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon Planner"
    if ("Call CheckInstalledPlannerOrigin" not in commands(hook, "Function NotePlannerInstall", "FunctionEnd") or
        commands(hook, "  Function CheckInstalledPlannerOrigin", "  FunctionEnd") != [
            f'ReadRegStr $R0 HKCU "{key}" "PlannerOrigin"', "!insertmacro CheckPlannerOrigin",
        ] or commands(hook, "  !macro NSIS_HOOK_POSTINSTALL", "  !macroend") != [
            'WriteRegStr SHCTX "${UNINSTKEY}" "PlannerOrigin" "${KLAXON_PLANNER_PIN}"',
        ] or "!insertmacro NSIS_HOOK_POSTINSTALL" not in commands(script, "Section Install", "SectionEnd")):
        raise ValueError("Expected per-user Planner origin checks and registration on maintenance")


def verify(pinned_origin=None, *, owner=False, side_by_side=False, rust=RUST, retained_installer=None):
    if side_by_side and (not owner or not pinned_origin):
        raise ValueError("--side-by-side requires an owner origin")
    output = rust / "target/windows-development"
    product, binary_stem, identifier = PRODUCT, BINARY_STEM, IDENTIFIER
    if pinned_origin is not None:
        match = re.fullmatch(r"https://([a-z0-9]+(?:-[a-z0-9]+)*)\.convex\.cloud", pinned_origin)
        if not match or len(match[1]) > 63:
            raise ValueError("Expected a canonical HTTPS Convex deployment origin")
        slug = match[1]
        if side_by_side:
            output = rust / "target/windows-side-by-side" / f"for-{slug}"
            product, binary_stem, identifier = "Klaxon Planner", "klaxon-planner", "com.klaxon.planner"
        elif owner:
            output = rust / "target/windows-owner-session" / f"for-{slug}"
            product = f"Klaxon Planner Candidate - {slug}"
            binary_stem = f"klaxon-planner-candidate-{slug}"
            identifier = f"dev.klaxon.v2.candidate.{slug}"
        else:
            folder = "_" + slug if re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", slug) else slug
            output = rust / "target/windows-development-pinned" / folder
            product = f"{PRODUCT} - {slug}"
            binary_stem = f"{BINARY_STEM}-{slug}"
            identifier = f"{IDENTIFIER}.{slug}"
    binary = binary_stem + ".exe"
    build = output / "cargo" / ("release" if owner else "debug")
    version = json.loads((rust / "tauri.conf.json").read_text(encoding="utf-8"))["version"]
    installer = build / f"bundle/nsis/{product}_{version}_x64-setup.exe"
    initial_installer_hash = hashlib.sha256(installer.read_bytes()).hexdigest()
    if retained_installer is not None:
        retained = retained_installer.resolve(strict=True)
        if retained.name != installer.name or hashlib.sha256(retained.read_bytes()).hexdigest() != initial_installer_hash:
            raise ValueError("Retained installer must match the built file name and SHA-256")
        installer = retained
    script = (build / "nsis/x64/installer.nsi").read_text(encoding="utf-8-sig")
    definitions = script.splitlines()
    for key, value in {
        "PRODUCTNAME": product, "VERSION": version, "MAINBINARYNAME": binary_stem,
        "MAINBINARYSRCPATH": str(build / binary),
        "BUNDLEID": identifier, "ARCH": "x64", "INSTALLMODE": "currentUser",
        "INSTALLWEBVIEW2MODE": "", "WEBVIEW2BOOTSTRAPPERPATH": "", "WEBVIEW2INSTALLERPATH": "",
        "MINIMUMWEBVIEW2VERSION": "", "UNINSTALLERSIGNCOMMAND": "",
        "UNINSTKEY": r"Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}",
        "MANUFACTURER": "klaxon", "MANUKEY": r"Software\${MANUFACTURER}",
        "MANUPRODUCTKEY": r"${MANUKEY}\${PRODUCTNAME}",
    }.items():
        if f'!define {key} "{value}"' not in definitions:
            raise ValueError(f"Unexpected installer setting for {key}")
    if pinned_origin:
        scheme = ("klaxon-planner-" if side_by_side else "klaxon-v2-") + slug
        verify_protocol(script, scheme if owner else None)
        hook = rust.parent / "windows-pinned-installer.nsh"
        installer_hook = hook
        if side_by_side:
            installer_hook = output / "installer-hooks.nsh"
            if installer_hook.read_text(encoding="utf-8").splitlines() != [
                f'!define KLAXON_PLANNER_PIN "{pinned_origin}"', f'!include "{hook}"',
            ]:
                raise ValueError("Expected the Planner installer hook to bind the deployment")
        if f'!include "{installer_hook}"' not in definitions:
            raise ValueError("Pinned installer does not guard its destination before replacing the uninstaller")
        for operation in (
            r'StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"',
            r'CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"',
            r'CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"',
            r'!insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"',
        ):
            if operation not in script:
                raise ValueError(f"Expected deployment-specific operation: {operation}")
        verify_pinned_maintenance(script, hook.read_text(encoding="utf-8"))
        if side_by_side:
            verify_planner_pin_hook(hook.read_text(encoding="utf-8"), script)
    else:
        verify_protocol(script, "klaxon-dev")
    install = commands(script, "Section Install", "SectionEnd")
    payload = [line for line in install if line.split()[0].lower() in ("file", "writeuninstaller")]
    if payload != ['File "${MAINBINARYSRCPATH}"', r'WriteUninstaller "$INSTDIR\uninstall.exe"']:
        raise ValueError(f"Unexpected files in the install section: {payload}")

    listing = subprocess.check_output(["7z", "l", "-ba", "-slt", installer], text=True)
    entries = sorted(line[7:] for line in listing.splitlines() if line.startswith("Path = "))
    plugins = ["System.dll", "nsDialogs.dll", "nsis_tauri_utils.dll", "StartMenu.dll", "modern-wizard.bmp"]
    expected = [binary] + ["$PLUGINSDIR\\" + name for name in plugins]
    if entries not in (sorted(expected), sorted([*expected, "uninstall.exe"])):
        raise ValueError(f"Unexpected installer archive entries: {entries}")

    original = (build / binary).read_bytes()
    packaged = subprocess.check_output(["7z", "x", "-so", installer, binary])
    # Tauri temporarily stamps the bundle type in the executable while packaging.
    marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
    if original.count(marker) != 1 or packaged != original.replace(marker, b"__TAURI_BUNDLE_TYPE_VAR_NSS"):
        raise ValueError("The archive executable differs from the compiled planner")
    if identifier.encode() not in packaged:
        raise ValueError("Bundle identifier missing from the executable")
    if owner:
        entropy = f"{identifier}/owner-session-v1/{pinned_origin}".encode()
        capture = f"{identifier}/pending-capture-v1/{pinned_origin}".encode()
        if not all(value in packaged for value in (entropy, capture, b"__KLAXON_NATIVE_OWNER_SESSION__")):
            raise ValueError("Expected the owner bridge and deployment-bound session scope in the executable")
        if side_by_side and (f"owner-session-for-{slug}".encode() not in packaged or
                             f"{scheme}://task/".encode() not in packaged):
            raise ValueError("Expected deployment-specific session storage and task activation")
    if pinned_origin:
        config = json.loads((output / "tauri.installer.conf.json").read_text(encoding="utf-8"))
        if owner:
            verify_owner_downgrade_policy(config, script)
        if side_by_side and config["app"]["windows"][0].get("dataDirectory") != f"for-{slug}":
            raise ValueError("Expected a deployment-specific WebView profile")
        if config["bundle"]["createUpdaterArtifacts"] or config["bundle"]["targets"] != ["nsis"]:
            raise ValueError("Expected only an NSIS package")
        csp = config["app"]["security"]["csp"]
        websocket_origin = pinned_origin.replace("https:", "wss:", 1)
        connect = f"connect-src ipc: http://ipc.localhost {pinned_origin} {websocket_origin}"
        directives = [d.strip() for d in csp.split(";") if d.strip().startswith("connect-src")]
        if directives != [connect] or csp.encode() not in packaged:
            raise ValueError("Expected the packaged CSP to allow only IPC and the pinned HTTPS/WSS origin")
    archive = installer.read_bytes()
    if hashlib.sha256(archive).hexdigest() != initial_installer_hash:
        raise ValueError("Installer changed during inspection")
    verify_unsigned(archive)
    verify_unsigned(packaged, x64=True)
    return {
        "installer": str(installer),
        "productName": product,
        "identifier": identifier,
        "installerSha256": initial_installer_hash,
        "packagedExeSha256": hashlib.sha256(packaged).hexdigest(),
        "buildExeSha256": hashlib.sha256(original).hexdigest(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust-dir", type=Path, default=RUST, help="the checked build's apps/native/src-tauri directory")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--pinned-origin", help="verify the pinned Development installer")
    modes.add_argument("--owner-origin", help="verify the release-profile owner candidate installer")
    parser.add_argument("--side-by-side", action="store_true", help="verify the stable Klaxon Planner install identity")
    parser.add_argument("--retained-installer", type=Path, help="inspect a staged copy and compare it to the build")
    options = parser.parse_args()
    owner = options.owner_origin is not None
    print(json.dumps(verify(options.owner_origin if owner else options.pinned_origin,
                            owner=owner, side_by_side=options.side_by_side, rust=options.rust_dir.resolve(),
                            retained_installer=options.retained_installer), indent=2))
