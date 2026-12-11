#!/usr/bin/env bash
# Runs scripts/ghidra/ApplyIl2CppNames.java with the pinned Ghidra on a Unity IL2CPP
# game's native binary and the method-addresses.tsv Decompilator wrote for it, and
# fails unless most methods end up as named functions.
#
#   bash .github/scripts/il2cpp-ghidra.sh <GameAssembly.dll> <method-addresses.tsv> <work folder>
#
# Needs Java 25 (Ghidra 12.2) on PATH, curl, sha256sum and unzip (Linux).
set -euo pipefail

bin=$1
tsv=$2
work=$3

# Pinned as in src/core/toolchain/manifest.ts. Hash: GitHub digest of the release asset.
url=https://github.com/NationalSecurityAgency/ghidra/releases/download/Ghidra_12.2_build/ghidra_12.2_PUBLIC_20261016.zip
sha=2c2cd776db3c1f6a097ba418922378ac3649cadd5e844a6f5f088ae628a7be67
size=569712708

mkdir -p "$work/project"
zip="$work/ghidra.zip"
curl -fsSL --retry 3 -o "$zip" "$url"
test "$(stat -c %s "$zip")" = "$size" || { echo "Ghidra download has the wrong size" >&2; exit 1; }
echo "$sha  $zip" | sha256sum -c -
unzip -q "$zip" -d "$work"
rm "$zip"
home="$work/ghidra_12.2_PUBLIC"

# Methods with native code (an RVA of 0 has none).
rows=$(tail -n +2 "$tsv" | awk -F'\t' '$1 !~ /^0x0+$/' | wc -l)
echo "method-addresses.tsv: $rows methods with native code"
"$home/support/analyzeHeadless" "$work/project" il2cpp -import "$bin" -noanalysis \
  -scriptPath "$PWD/scripts/ghidra" -postScript ApplyIl2CppNames.java "$tsv" -deleteProject 2>&1 | tee "$work/ghidra.log"

line=$(grep -oE 'ApplyIl2CppNames: [0-9]+ functions renamed, [0-9]+ created, [0-9]+ more methods share a function, [0-9]+ could not be named' "$work/ghidra.log" | tail -n 1 || true)
if [ -z "$line" ]; then
  echo "ApplyIl2CppNames did not report: the script did not compile or did not run" >&2
  exit 1
fi
read -r renamed created shared failed <<< "$(echo "${line#ApplyIl2CppNames: }" | grep -oE '[0-9]+' | tr '\n' ' ')"
functions=$((renamed + created))
named=$((functions + shared))
echo "$functions functions named; $named of $rows methods placed ($failed could not be named)"
if [ "$functions" -lt 1000 ] || [ $((named * 10)) -lt $((rows * 9)) ]; then
  echo "too few methods named" >&2
  exit 1
fi
