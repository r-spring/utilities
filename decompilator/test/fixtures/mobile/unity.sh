#!/usr/bin/env bash
# Fetch two small Unity IL2CPP test games (Windows builds) from Cpp2IL's own test files,
# at a pinned commit, for the Unity integration test. Nothing is committed here: the
# games are downloaded in CI and checked by size and git blob hash.
#
#   bash test/fixtures/mobile/unity.sh <out>
#
# Each game keeps its layout: <game>/GameAssembly.dll,
# <game>/<game>_Data/globalgamemanagers and
# <game>/<game>_Data/il2cpp_data/Metadata/global-metadata.dat.
set -euo pipefail

out="$1"
mkdir -p "$out"
# Cpp2IL 2022.1.0-pre-release.21 (MIT); TestFiles/ holds games its authors built with Unity.
commit=12c8b4413900558a14e30adc4fc4d13d82383901
base="https://raw.githubusercontent.com/SamboyCoding/Cpp2IL/$commit/TestFiles"

# path under TestFiles | size | git blob SHA-1 (from the GitHub tree at the commit)
files=(
  "Simple_2019_4_34/GameAssembly.dll|10529280|8afac62a9b03af9785abe2b56d2bf388635dd270"
  "Simple_2019_4_34/Simple_2019_4_34_Data/globalgamemanagers|41700|80ca44ba9bf8e414ae179240ec57f79f770f8f8e"
  "Simple_2019_4_34/Simple_2019_4_34_Data/il2cpp_data/Metadata/global-metadata.dat|2594096|205a4e8b7bba4b9e3ec77d0f07c62de013343883"
  "Simple_2022_3_35/GameAssembly.dll|6481920|7d17bee1024fbbc22f8f6c005a45cd644b017d57"
  "Simple_2022_3_35/Simple_2022_3_35_Data/globalgamemanagers|65268|f5f78bd2c66f5063e61933beb9e9bbf5f16e0120"
  "Simple_2022_3_35/Simple_2022_3_35_Data/il2cpp_data/Metadata/global-metadata.dat|1892268|10dde3658c531894bd16df3e66f0fb1ef81fce9e"
)

for spec in "${files[@]}"; do
  IFS='|' read -r rel size sha <<< "$spec"
  dest="$out/$rel"
  mkdir -p "$(dirname "$dest")"
  curl -fsSL --retry 3 -o "$dest" "$base/$rel"
  got_size="$(wc -c < "$dest" | tr -d ' ')"
  got_sha="$(git hash-object "$dest")"
  if [ "$got_size" != "$size" ] || [ "$got_sha" != "$sha" ]; then
    echo "::error::$rel: expected $size bytes, blob $sha; got $got_size bytes, blob $got_sha"
    exit 1
  fi
  echo "fetched $rel ($size bytes, blob $sha)"
done
