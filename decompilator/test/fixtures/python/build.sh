#!/usr/bin/env bash
# Builds the Python fixtures from app/ with the python (and packagers) on PATH.
#
#   bash test/fixtures/python/build.sh <output folder> [parts...]
#
# Parts (default: pyinstaller bytecode):
#   pyinstaller   onefile/pyfixture[.exe] and onedir/pyfixture/pyfixture[.exe]
#   key=<key>     PyInstaller 4 and 5 only: one file, modules encrypted (needs tinyaes)
#   app           macOS: app/pyfixture.app, a windowed .app bundle
#   bytecode      pricing.pyc (compiled by python itself) and fixture.pyz, a zip
#                 application of bytecode only
#   py2exe        py2exe/main.exe with library.zip beside it (Windows)
#   nuitka        nuitka/: a one-file program and its standalone folder (needs gcc)
#   cython        cython/pricing.*.so or .pyd, a Cython extension module
#
# Always: python-version.txt ("3.12").
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
shift
if [ "$#" -eq 0 ]; then set -- pyinstaller bytecode; fi
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pyfixture-work"
rm -rf "$work"
mkdir -p "$work"
cp -R "$here/app" "$work/src"

python -c "import sys; print('%d.%d' % sys.version_info[:2])" > "$out/python-version.txt"

pyinstaller() {
  python -m PyInstaller --noconfirm --clean --log-level WARN --name pyfixture --workpath "$work/build-$1" --specpath "$work/spec-$1" "${@:2}" "$work/src/main.py"
}

for part in "$@"; do
  case "$part" in
    pyinstaller)
      python -m PyInstaller --version > "$out/pyinstaller-version.txt"
      pyinstaller onefile --onefile --distpath "$out/onefile"
      pyinstaller onedir --onedir --distpath "$out/onedir"
      ;;
    key=*)
      python -m PyInstaller --version > "$out/pyinstaller-version.txt"
      pyinstaller key --onefile --key "${part#key=}" --distpath "$out/onefile"
      touch "$out/encrypted"
      ;;
    app)
      pyinstaller app --onedir --windowed --distpath "$out/app"
      ;;
    bytecode)
      # A single module compiled by python itself (legacy layout: pricing.pyc next to pricing.py).
      mkdir -p "$work/pyc"
      cp "$work/src/inventory/pricing.py" "$work/pyc/pricing.py"
      python -m compileall -q -b "$work/pyc"
      cp "$work/pyc/pricing.pyc" "$out/pricing.pyc"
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
      ;;
    py2exe)
      # Run from the sources so the inventory package is found.
      (cd "$work/src" && python - "$out/py2exe" <<'EOF'
import sys
from py2exe import freeze
freeze(console=["main.py"], options={"dist_dir": sys.argv[1]})
EOF
      )
      ;;
    nuitka)
      (cd "$work/src" && python -m nuitka --onefile --assume-yes-for-downloads --output-dir="$work/nuitka" main.py)
      mkdir -p "$out/nuitka"
      cp "$work/nuitka/main.bin" "$out/nuitka/onefile.bin"
      # The standalone folder the one-file program was packed from, when Nuitka keeps it.
      if [ -f "$work/nuitka/main.dist/main.bin" ]; then cp "$work/nuitka/main.dist/main.bin" "$out/nuitka/standalone.bin"; fi
      ;;
    cython)
      mkdir -p "$work/cython" "$out/cython"
      cp "$work/src/inventory/pricing.py" "$work/cython/pricing.py"
      (cd "$work/cython" && cythonize -3 -i pricing.py)
      find "$work/cython" -maxdepth 1 \( -name 'pricing*.so' -o -name 'pricing*.pyd' \) -exec cp {} "$out/cython/" \;
      ;;
    *) echo "unknown part $part" >&2; exit 2 ;;
  esac
done

find "$out" -maxdepth 2 | sort | head -n 40 || true
