; NSIS lets the caller override the install and uninstall directory.
; Check the product's registry key before replacing an existing uninstall.exe.
!macro RequirePinnedInstallOwner
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $R0 != '$\"$INSTDIR\uninstall.exe$\"'
    Abort "This folder does not belong to ${PRODUCTNAME}."
  ${EndIf}
!macroend

; The maintenance page offers "Uninstall before installing". It runs the previous uninstaller in place, which removes
; the product's registry key and files but cannot delete the uninstall.exe it is running from. Judged by the registry
; alone, the product's own folder then looks foreign and the install that follows is refused, leaving nothing
; installed. So the registered uninstaller is noted once, when the installer opens, before any page can run it.
Var PlannerUninstallerAtStart

; An existing uninstall.exe may be replaced when it is this product's now, or was when the installer opened.
!macro RequirePinnedInstallFolder
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $R0 != '$\"$INSTDIR\uninstall.exe$\"'
  ${AndIf} $PlannerUninstallerAtStart != '$\"$INSTDIR\uninstall.exe$\"'
    Abort "This folder has an uninstall.exe that does not belong to ${PRODUCTNAME}. Choose another folder. If the file is left over from an earlier ${PRODUCTNAME}, delete it and run setup again."
  ${EndIf}
!macroend

; Compare the installed version again in the install section. Silent and update
; invocations can reach it without a selection on the maintenance page.
!macro CheckPinnedInstallVersion
  ${If} $R0 != ""
    nsis_tauri_utils::SemverCompare "${VERSION}" $R0
    Pop $R0
    ${If} $R0 == -1
      SetErrorLevel 2
      Abort "A newer version of ${PRODUCTNAME} is installed."
    ${EndIf}
  ${EndIf}
!macroend

!ifdef KLAXON_PLANNER_PIN
  !macro CheckPlannerOrigin
    ${If} $R0 != ""
    ${AndIf} $R0 != "${KLAXON_PLANNER_PIN}"
      MessageBox MB_OK|MB_ICONSTOP "Uninstall Klaxon Planner before switching deployments." /SD IDOK
      SetErrorLevel 3
      Quit
    ${EndIf}
  !macroend

  ; Check before a maintenance page can invoke the previous uninstaller.
  ; This include precedes Tauri's UNINSTKEY definition.
  Function CheckInstalledPlannerOrigin
    ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon Planner" "PlannerOrigin"
    !insertmacro CheckPlannerOrigin
  FunctionEnd

  !macro NSIS_HOOK_POSTINSTALL
    WriteRegStr SHCTX "${UNINSTKEY}" "PlannerOrigin" "${KLAXON_PLANNER_PIN}"
  !macroend
!endif

; Runs when the installer's window opens, before the maintenance page. A silent install has no window and no
; maintenance page, so the registry is still intact when its files are copied.
; This include precedes Tauri's UNINSTKEY definition, hence the spelled-out key.
!define MUI_CUSTOMFUNCTION_GUIINIT NotePlannerInstall
Function NotePlannerInstall
  !ifdef KLAXON_PLANNER_PIN
    ReadRegStr $PlannerUninstallerAtStart HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon Planner" "UninstallString"
    Call CheckInstalledPlannerOrigin
  !else
    ; Only Klaxon Planner is registered under that key. Another product built with this hook notes nothing, so it
    ; cannot take over Planner's folder, and the registry alone decides for it.
    StrCpy $PlannerUninstallerAtStart ""
  !endif
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\klaxon.exe"
    Abort "Klaxon is installed in this folder. Choose a separate folder for ${PRODUCTNAME}."
  ${EndIf}
  !ifdef KLAXON_PLANNER_PIN
    Call CheckInstalledPlannerOrigin
  !endif
  !if "${ALLOWDOWNGRADES}" == "false"
    ReadRegStr $R0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    !insertmacro CheckPinnedInstallVersion
  !endif
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
    !insertmacro RequirePinnedInstallFolder
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro RequirePinnedInstallOwner
!macroend

; "Start Klaxon when I sign in to Windows" (Settings) is a value under the user's Run key, named after the app.
; Uninstalling removes it. An update, which runs the previous uninstaller first, keeps the owner's choice.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${BUNDLEID}"
  ${EndIf}
!macroend
