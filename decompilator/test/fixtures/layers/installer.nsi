; A small NSIS installer for the layer tests, built by test/fixtures/layers/build.sh:
;
;   makensis -DOUTFILE=<setup.exe> -DPAYLOAD=<folder> [-DELECTRON] installer.nsi
;
; Plain: installs Fixture.dll and readme.txt. ELECTRON: carries the app the way
; electron-builder does, as one app-64.7z in the plug-ins folder.
Unicode true
Name "Decompilator Fixture"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\DecompilatorFixture"
RequestExecutionLevel user
SetCompressor /SOLID lzma

Page directory
Page instfiles

Section "Main"
!ifdef ELECTRON
  InitPluginsDir
  File "/oname=$PLUGINSDIR\app-64.7z" "${PAYLOAD}/app-64.7z"
!else
  SetOutPath "$INSTDIR"
  File "${PAYLOAD}/Fixture.dll"
  File "${PAYLOAD}/readme.txt"
!endif
SectionEnd
