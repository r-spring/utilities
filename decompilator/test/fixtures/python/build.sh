#!/usr/bin/env bash
# Builds the Python fixtures from app/ with the python (and PyInstaller) on PATH.
#
#   bash test/fixtures/python/build.sh <output folder> [--key <key>] [--app]
#
# Writes:
#   onefile/pyfixture[.exe]            PyInstaller, one file
#   onedir/pyfixture/pyfixture[.exe]   PyInstaller, one folder
#   app/pyfixture.app/...              macOS only, with --app: a windowed .app bundle
#   pricing.pyc                        one module compiled by python itself
#   fixture.pyz                        a zip application of bytecode only
#   python-version.txt                 "3.12"
#   pyinstaller-version.txt            "6.11.1"
#
# --key: PyInstaller 4 and 5 only, encrypts the modules (needs tinyaes); the one-file
# build only.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
shift
key=""
app=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --key) key="$2"; shift 2 ;;
    --app) app=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pyfixture-work"
rm -rf "$work"
mkdir -p "$work"
cp -R "$here/app" "$work/src"

python -c "import sys; print('%d.%d' % sys.version_info[:2])" > "$out/python-version.txt"
python -m PyInstaller --version > "$out/pyinstaller-version.txt"

pyinstaller() {
  python -m PyInstaller --noconfirm --clean --log-level WARN --name pyfixture --workpath "$work/build-$1" --specpath "$work/spec-$1" "${@:2}" "$work/src/main.py"
}

if [ -n "$key" ]; then
  pyinstaller key --onefile --key "$key" --distpath "$out/onefile"
else
  pyinstaller onefile --onefile --distpath "$out/onefile"
  pyinstaller onedir --onedir --distpath "$out/onedir"
  if [ -n "$app" ]; then
    pyinstaller app --onedir --windowed --distpath "$out/app"
  fi
fi

# A single module compiled by python itself (legacy layout: pricing.pyc next to pricing.py).
python -m compileall -q -b "$work/src/inventory"
cp "$work/src/inventory/pricing.pyc" "$out/pricing.pyc"

# A zip application of bytecode only: __main__.pyc and inventory/*.pyc.
mkdir -p "$work/zipapp"
cp -R "$work/src/inventory" "$work/zipapp/inventory"
cp "$work/src/main.py" "$work/zipapp/__main__.py"
python -m compileall -q -b "$work/zipapp"
find "$work/zipapp" -name '*.py' -delete
find "$work/zipapp" -name '__pycache__' -type d -prune -exec rm -rf {} +
# python -m zipapp wants a __main__.py; this archive has only __main__.pyc.
python - "$work/zipapp" "$out/fixture.pyz" <<'EOF'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for folder, _dirs, files in sorted(os.walk(src)):
        for name in sorted(files):
            full = os.path.join(folder, name)
            z.write(full, os.path.relpath(full, src).replace(os.sep, "/"))
EOF

ls "$out" "$out/onefile"
