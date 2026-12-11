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
# swf:    swf/demo.swf (zlib), demo-fws.swf (none) and demo-zws.swf (LZMA), ActionScript 3
#         from the Haxe sources in swf/ (haxe on PATH), with inner.swf embedded.
# java:   java/obfuscated.jar, classes with obfuscator-style names (javac and jar on PATH).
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
    swf)
      # Haxe writes SWF itself, with no Adobe SDK. demo.swf is ActionScript 3 with
      # demo.Main, demo.Account and demo.Payload, which embeds inner.swf as binary data
      # (the way loaders hide the real movie). The movie is written zlib-compressed
      # (demo.swf, as Haxe writes it), uncompressed (demo-fws.swf) and LZMA-compressed
      # (demo-zws.swf, from demo-fws.swf with Python's lzma, as Flash's ZWS layout wants).
      d="$out/swf"
      rm -rf "$d"
      mkdir -p "$d/src"
      cp -R "$here/swf/." "$d/src/"
      (
        cd "$d/src"
        haxe --version > ../versions.txt 2>&1
        haxe --class-path . --main Inner --swf inner.swf --swf-version 11
        haxe --class-path . --main demo.Main --swf ../demo.swf --swf-version 11 -D swf-header=550:400:24:336699
        haxe --class-path . --main demo.Main --swf ../demo-fws.swf --swf-version 11 -D no-swf-compress
      )
      python3 - "$d/demo-fws.swf" "$d/demo-zws.swf" <<'PY'
import lzma, struct, sys
data = open(sys.argv[1], 'rb').read()
assert data[:3] == b'FWS', data[:3]
# .lzma ("alone") is 5 property bytes, an 8-byte size, then the stream; ZWS keeps the
# 8-byte SWF header, then the stream's length, the properties and the stream.
alone = lzma.compress(data[8:], format=lzma.FORMAT_ALONE, filters=[{'id': lzma.FILTER_LZMA1, 'dict_size': 1 << 20}])
props, packed = alone[:5], alone[13:]
open(sys.argv[2], 'wb').write(b'ZWS' + data[3:8] + struct.pack('<I', len(packed)) + props + packed)
PY
      cat "$d/versions.txt"
      ;;
    java)
      # Names like an obfuscator leaves them (package a, class a, methods a and b), for
      # JADX's renaming. javac and jar from the JDK on PATH.
      d="$out/java"
      rm -rf "$d"
      mkdir -p "$d/classes"
      javac -version > "$d/versions.txt" 2>&1
      javac --release 8 -d "$d/classes" "$here/java/a/a.java" "$here/java/a/b.java"
      jar --create --file "$d/obfuscated.jar" -C "$d/classes" .
      cat "$d/versions.txt"
      ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
done
ls -lR "$out" | head -n 80
