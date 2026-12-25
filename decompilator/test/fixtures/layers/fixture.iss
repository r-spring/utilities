; A small Inno Setup installer for the layer tests, built on Windows by
; test/fixtures/layers/build.sh:
;
;   ISCC /DPayload=<folder> /O<output folder> /F<name> fixture.iss
;
; /DEscape adds a file that is installed outside the application folder.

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
#ifdef Escape
Source: "{#Payload}\readme.txt"; DestDir: "{app}\..\..\..\escaped"; DestName: "escaped.txt"
#endif
