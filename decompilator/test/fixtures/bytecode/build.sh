#!/usr/bin/env bash
# Builds the bytecode integration-test fixtures from the sources next to this script.
#
#   bash test/fixtures/bytecode/build.sh <output folder> <part>...
#
# lua:    lua/lua5N.luac and lua5N-stripped.luac for Lua 5.1 to 5.4 (luac5.N), and
#         luajit.ljbc (with debug info) and luajit-stripped.ljbc (luajit -b), each with
#         the compiler's own listing (.list) to compare the built-in listing against.
# A part whose compiler is missing fails the script.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
shift
mkdir -p "$out"
out="$(cd "$out" && pwd)"

for part in "$@"; do
  case "$part" in
    lua)
      d="$out/lua"
      rm -rf "$d"
      mkdir -p "$d"
      cp "$here/lua/fixture.lua" "$d/fixture.lua"
      # Compile from inside the folder so every chunk is named "@fixture.lua".
      (
        cd "$d"
        : > versions.txt
        for v in 5.1 5.2 5.3 5.4; do
          n="lua${v/./}"
          "luac$v" -o "$n.luac" fixture.lua
          "luac$v" -s -o "$n-stripped.luac" fixture.lua
          "luac$v" -l -l -p fixture.lua > "$n.list"
          "luac$v" -v >> versions.txt 2>&1
        done
        luajit -b -g fixture.lua luajit.ljbc
        luajit -b -s fixture.lua luajit-stripped.ljbc
        luajit -bl fixture.lua > luajit.list
        luajit -v >> versions.txt
      )
      cat "$d/versions.txt"
      ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
done
ls -lR "$out" | head -n 80
