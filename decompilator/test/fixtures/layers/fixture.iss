; A small Inno Setup installer for the layer tests, built on Windows by
; test/fixtures/layers/build.sh:
;
;   ISCC /DPayload=<folder> /O<output folder> /F<name> fixture.iss

[Setup]
AppName=Decompilator Fixture
AppVersion=1.0
DefaultDirName={localappdata}\DecompilatorFixture
PrivilegesRequired=lowest
DisableDirPage=yes
DisableProgramGroupPage=yes
Uninstallable=no
OutputBaseFilename=setup-inno
Compression=lzma2
SolidCompression=yes

[Files]
Source: "{#Payload}\Fixture.dll"; DestDir: "{app}"
Source: "{#Payload}\readme.txt"; DestDir: "{app}"
