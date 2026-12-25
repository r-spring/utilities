#!/usr/bin/env bash
# Builds the native fixtures for test/integration/native.itest.ts.
#
#   bash test/fixtures/native/build.sh <output folder> <part>...
#
# Parts (each writes <output>/native/<part>/):
#   c             hello      (cc -O0; symbols, no debug information)
#   cpp           shapes     (c++ -O1 -g: classes, virtual functions, RTTI, DWARF)
#   cpp-stripped  shapes     (c++ -O1, symbol table stripped: only RTTI names the classes)
#   go            hello      (go build)
#   go-stripped   hello      (go build -ldflags="-s -w": Go metadata only)
#   rust          hello      (rustc -C opt-level=1)
# The MSVC fixtures are built by build-msvc.ps1. A part whose compiler is missing fails.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
shift
mkdir -p "$out/native"
out="$(cd "$out" && pwd)/native"
exe=""
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) exe=".exe" ;; esac

for part in "$@"; do
  dir="$out/$part"
  rm -rf "$dir"
  mkdir -p "$dir"
  case "$part" in
    c) cc -O0 -o "$dir/hello" "$here/hello.c" ;;
    cpp) c++ -O1 -g -o "$dir/shapes" "$here/shapes.cpp" ;;
    cpp-stripped)
      c++ -O1 -o "$dir/shapes" "$here/shapes.cpp"
      strip "$dir/shapes"
      ;;
    go) (cd "$dir" && go build -o "hello$exe" "$here/hello.go") ;;
    go-stripped) (cd "$dir" && go build -ldflags="-s -w" -o "hello$exe" "$here/hello.go") ;;
    rust) (cd "$dir" && rustc -C opt-level=1 -o "hello$exe" "$here/hello.rs") ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
  echo "$part:"
  ls -l "$dir"
done
