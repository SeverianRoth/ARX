Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef VELOPACK_SETUP
  !error "VELOPACK_SETUP is required"
!endif
!ifndef OUTPUT_FILE
  !error "OUTPUT_FILE is required"
!endif
!ifndef PRODUCT_ICON
  !error "PRODUCT_ICON is required"
!endif
!ifndef PRODUCT_VERSION
  !error "PRODUCT_VERSION is required"
!endif

Name "ARX"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\ARX"
InstallDirRegKey HKCU "Software\ARX" "InstallDirectory"
RequestExecutionLevel user
Icon "${PRODUCT_ICON}"
BrandingText "ARX"
ShowInstDetails show
; The inner official Setup.exe is already compressed and signed as a complete
; boundary. Store it verbatim so release verification can reject truncated or
; substituted bootstrap output by size and PE checks.
SetCompress off
ManifestDPIAware true

VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "ARX"
VIAddVersionKey /LANG=1033 "FileDescription" "ARX Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "ARX"

!define MUI_ABORTWARNING
!define MUI_ICON "${PRODUCT_ICON}"
!define MUI_WELCOMEPAGE_TITLE "Install ARX ${PRODUCT_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Choose where ARX should be installed. Existing folders are never overwritten by this installer."
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ValidateInstallDirectoryPage
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\ARX.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ARX"
!define MUI_FINISHPAGE_NOREBOOTSUPPORT
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "English"

Function GetInstallDirectoryState
  StrCmp "$INSTDIR" "" directoryInvalid
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\*"
  IfErrors directoryEmpty

directoryScan:
  StrCmp "$1" "" directoryEmptyAfterScan
  StrCmp "$1" "." directoryNext
  StrCmp "$1" ".." directoryNext
  FindClose $0
  Push "not-empty"
  Return

directoryNext:
  ClearErrors
  FindNext $0 $1
  IfErrors directoryEmptyAfterScan
  Goto directoryScan

directoryEmptyAfterScan:
  FindClose $0
directoryEmpty:
  Push "empty"
  Return

directoryInvalid:
  Push "invalid"
FunctionEnd

Function ValidateInstallDirectoryPage
  Call GetInstallDirectoryState
  Pop $0
  StrCmp "$0" "empty" validationDone
  MessageBox MB_OK|MB_ICONSTOP "Choose a new or empty folder. ARX will not erase or replace an existing installation folder." /SD IDOK
  Abort

validationDone:
FunctionEnd

Section "Install ARX" InstallArx
  Call GetInstallDirectoryState
  Pop $0
  StrCmp "$0" "empty" directoryConfirmed
  MessageBox MB_OK|MB_ICONSTOP "The selected folder is no longer empty. Setup stopped without changing it." /SD IDOK
  SetErrorLevel 2
  Quit

directoryConfirmed:
  SetOutPath "$PLUGINSDIR"
  File /oname=ARX-Velopack-Setup.exe "${VELOPACK_SETUP}"
  DetailPrint "Installing ARX into $INSTDIR"
  ExecWait '"$PLUGINSDIR\ARX-Velopack-Setup.exe" --silent --installto "$INSTDIR"' $0
  StrCmp $0 0 installComplete
  MessageBox MB_OK|MB_ICONSTOP "ARX installation failed with exit code $0. The selected folder may be inspected or removed manually." /SD IDOK
  SetErrorLevel $0
  Quit

installComplete:
  WriteRegStr HKCU "Software\ARX" "InstallDirectory" "$INSTDIR"
SectionEnd
