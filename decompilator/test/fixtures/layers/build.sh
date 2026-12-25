#!/usr/bin/env bash
# Builds the fixtures for the layer tests (test/integration/layers.itest.ts).
#
#   bash test/fixtures/layers/build.sh <fixtures folder> [installers] [inno] [msi]
#
# The fixtures folder must already hold fixture.jar and dotnet/Fixture.dll
# (bash test/fixtures/build.sh <folder> java dotnet). Output goes to <folder>/layers.
#
# installers: setup-nsis.exe, an NSIS installer holding Fixture.dll (makensis);
#             setup-electron.exe, an NSIS installer holding an app the way
#             electron-builder ships one ($PLUGINSDIR/app-64.7z with resources/app.asar);
#             nested.tar.gz, a tar.gz holding a 7z holding lib/fixture.jar (7zz or 7z, tar);
#             hello-upx, a static C program packed with UPX, and hello-static (gcc, upx).
# inno:       setup-inno.exe, an Inno Setup installer holding Fixture.dll (ISCC, Windows);
#             INNO_OUTPUT names it otherwise. INNO_ESCAPE=1 adds a file that is installed
#             outside the application folder (".." in its path).
# msi:        fixture.msi holding Fixture.dll (the WiX .NET tool, Windows).
# A part whose tool is missing fails the script.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
fixtures="$(cd "$1" && pwd)"
shift
out="$fixtures/layers"
work="$fixtures/layers-work"
rm -rf "$work"
mkdir -p "$out" "$work/payload"
cp "$fixtures/dotnet/Fixture.dll" "$work/payload/"
printf 'Decompilator layer fixture.\n' > "$work/payload/readme.txt"

# A path for a Windows program (Git Bash); the same path elsewhere.
winpath() { if command -v cygpath > /dev/null; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

for part in "$@"; do
  case "$part" in
    installers)
      sevenzip="$(command -v 7zz || command -v 7z)"

      makensis -V2 -DOUTFILE="$out/setup-nsis.exe" -DPAYLOAD="$work/payload" "$here/installer.nsi"

      mkdir -p "$work/app/dist" "$work/electron/resources" "$work/electron-payload"
      printf '{"name":"demo-app","version":"1.0.0","main":"dist/main.js"}\n' > "$work/app/package.json"
      cat > "$work/app/dist/main.js" << 'EOF'
const { app, BrowserWindow } = require('electron');

function createWindow() {
  const win = new BrowserWindow({ width: 800, height: 600 });
  win.loadFile('index.html');
}

app.whenReady().then(createWindow);
EOF
      printf '<!doctype html><title>Demo</title>\n' > "$work/app/index.html"
      node "$here/make-asar.mjs" "$work/app" "$work/electron/resources/app.asar"
      printf 'The Electron licence would be here.\n' > "$work/electron/LICENSE.electron.txt"
      (cd "$work/electron" && "$sevenzip" a -bd -bso0 "$work/electron-payload/app-64.7z" resources LICENSE.electron.txt)
      makensis -V2 -DELECTRON -DOUTFILE="$out/setup-electron.exe" -DPAYLOAD="$work/electron-payload" "$here/installer.nsi"

      mkdir -p "$work/nested/lib" "$work/outer"
      cp "$fixtures/fixture.jar" "$work/nested/lib/"
      cp "$work/payload/readme.txt" "$work/nested/"
      (cd "$work/nested" && "$sevenzip" a -bd -bso0 "$work/outer/nested.7z" lib readme.txt)
      printf 'Notes next to the 7z.\n' > "$work/outer/notes.txt"
      tar -czf "$out/nested.tar.gz" -C "$work/outer" nested.7z notes.txt

      gcc -O0 -static -o "$out/hello-static" "$here/../native/hello.c"
      rm -f "$out/hello-upx"
      upx -q --best -o "$out/hello-upx" "$out/hello-static"
      ;;
    inno)
      iscc="${ISCC:-}"
      if [ -z "$iscc" ]; then
        for c in "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" "/c/Program Files/Inno Setup 6/ISCC.exe"; do
          if [ -f "$c" ]; then iscc="$c"; break; fi
        done
      fi
      [ -n "$iscc" ] || { echo "ISCC (Inno Setup) was not found; set ISCC." >&2; exit 1; }
      # Keep Git Bash from rewriting the /switches as paths. ISCC prints its version first.
      MSYS_NO_PATHCONV=1 "$iscc" "/DPayload=$(winpath "$work/payload")" "/O$(winpath "$out")" "/F${INNO_OUTPUT:-setup-inno}" ${INNO_ESCAPE:+/DEscape} "$(winpath "$here/fixture.iss")"
      ;;
    msi)
      wix build "$(winpath "$here/fixture.wxs")" -d "Payload=$(winpath "$work/payload")" -o "$(winpath "$out/fixture.msi")"
      ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
done
rm -rf "$work"
ls -l "$out"
