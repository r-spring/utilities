#!/usr/bin/env bash
# Compile test/fixtures/mobile/bundle.js to Hermes bytecode with one compiler per bytecode
# version, taken from the npm packages React Native ships them in (hermes-engine,
# react-native, hermes-compiler). Linux x64 only. Writes <out>/v<version>-<package>.hbc and
# <out>/hermes-fixtures.tsv (file, expected version, package, compiler version).
#
#   bash test/fixtures/mobile/hermes.sh <out>
set -euo pipefail

out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# expected bytecode version | npm package@version | compiler path inside the package
specs=(
  "59|hermes-engine@0.1.1|linux64-bin/hermes"
  "62|hermes-engine@0.2.1|linux64-bin/hermes"
  "71|hermes-engine@0.3.0|linux64-bin/hermes"
  "74|hermes-engine@0.4.3|linux64-bin/hermes"
  "76|hermes-engine@0.7.2|linux64-bin/hermesc"
  "83|hermes-engine@0.8.1|linux64-bin/hermesc"
  "84|hermes-engine@0.11.0|linux64-bin/hermesc"
  "85|react-native@0.69.12|sdks/hermesc/linux64-bin/hermesc"
  "89|react-native@0.70.15|sdks/hermesc/linux64-bin/hermesc"
  "90|react-native@0.71.19|sdks/hermesc/linux64-bin/hermesc"
  "94|react-native@0.72.17|sdks/hermesc/linux64-bin/hermesc"
  "96|hermes-compiler@0.17.0|hermesc/linux64-bin/hermesc"
  "98|hermes-compiler@250829098.0.19|hermesc/linux64-bin/hermesc"
  "99|hermes-compiler@260318099.0.9|hermesc/linux64-bin/hermesc"
)

printf 'file\texpected\tpackage\tcompiler\n' > "$out/hermes-fixtures.tsv"
failed=0
for spec in "${specs[@]}"; do
  IFS='|' read -r version pkg bin <<< "$spec"
  dir="$work/${pkg//[@\/]/_}"
  mkdir -p "$dir"
  # npm pack downloads the tarball only: no install, no scripts.
  tgz="$(cd "$dir" && npm pack --silent "$pkg" 2>/dev/null | tail -n 1)"
  tar -xzf "$dir/$tgz" -C "$dir" "package/$bin"
  compiler="$dir/package/$bin"
  chmod +x "$compiler"
  name="v${version}-${pkg//[@\/]/-}.hbc"
  if "$compiler" -O -emit-binary -out "$out/$name" "$here/bundle.js"; then
    vline="$("$compiler" -version 2>&1 | grep -iE 'version|bytecode' | tr '\n' ' ' | tr '\t' ' ' || true)"
    printf '%s\t%s\t%s\t%s\n' "$name" "$version" "$pkg" "$vline" >> "$out/hermes-fixtures.tsv"
    echo "compiled $name with $pkg: $vline"
  else
    echo "::error::$pkg could not compile the fixture"
    failed=1
  fi
done
cat "$out/hermes-fixtures.tsv"
exit "$failed"
