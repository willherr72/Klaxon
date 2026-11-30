; NSIS lets the caller override the install and uninstall directory.
; Check the product's registry key before replacing an existing uninstall.exe.
!macro RequirePinnedInstallOwner
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $R0 != '$\"$INSTDIR\uninstall.exe$\"'
    Abort "This folder does not belong to ${PRODUCTNAME}."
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
  !define MUI_CUSTOMFUNCTION_GUIINIT CheckInstalledPlannerOrigin
  Function CheckInstalledPlannerOrigin
    ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Klaxon Planner" "PlannerOrigin"
    !insertmacro CheckPlannerOrigin
  FunctionEnd

  !macro NSIS_HOOK_POSTINSTALL
    WriteRegStr SHCTX "${UNINSTKEY}" "PlannerOrigin" "${KLAXON_PLANNER_PIN}"
  !macroend
!endif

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
    !insertmacro RequirePinnedInstallOwner
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro RequirePinnedInstallOwner
!macroend
