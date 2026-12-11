#!/usr/bin/env bash
# Builds the bytecode integration-test fixtures from the sources next to this script.
#
#   bash test/fixtures/bytecode/build.sh <output folder> <part>...
#
# lua:    lua/lua5N.luac and lua5N-stripped.luac for Lua 5.1 to 5.4 (luac5.N), and
#         luajit.ljbc (with debug info) and luajit-stripped.ljbc (luajit -b), each with
#         the compiler's own listing (.list) to compare the built-in listing against.
# evm:    evm/Vault.bin (creation code, hex), Vault.runtime.hex, Vault.runtime.evm (raw),
#         Vault.deploy.hex (creation code + constructor arguments) and solc's selector
#         list (Vault.hashes.txt), from evm/Vault.sol with solc ($SOLC or PATH).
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
    evm)
      # solc from $SOLC (CI downloads a pinned static binary) or PATH.
      solc="${SOLC:-solc}"
      d="$out/evm"
      rm -rf "$d"
      mkdir -p "$d"
      "$solc" --version > "$d/versions.txt"
      "$solc" --optimize --bin --bin-runtime -o "$d/solc" "$here/evm/Vault.sol"
      "$solc" --hashes "$here/evm/Vault.sol" > "$d/Vault.hashes.txt"
      # Creation code as solc writes it (hex, no 0x), the runtime code as 0x-hex and as raw
      # bytes, and a deployment: creation code plus the ABI-encoded argument "decompilator".
      cp "$d/solc/Vault.bin" "$d/Vault.bin"
      printf '0x%s\n' "$(tr -d '\n' < "$d/solc/Vault.bin-runtime")" > "$d/Vault.runtime.hex"
      tr -d '\n' < "$d/solc/Vault.bin-runtime" | xxd -r -p > "$d/Vault.runtime.evm"
      args="0000000000000000000000000000000000000000000000000000000000000020"
      args+="000000000000000000000000000000000000000000000000000000000000000c"
      args+="6465636f6d70696c61746f720000000000000000000000000000000000000000"
      printf '0x%s%s\n' "$(tr -d '\n' < "$d/solc/Vault.bin")" "$args" > "$d/Vault.deploy.hex"
      cat "$d/versions.txt" "$d/Vault.hashes.txt"
      ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
done
ls -lR "$out" | head -n 80
