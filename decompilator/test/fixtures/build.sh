#!/usr/bin/env bash
# Builds the integration-test fixtures from the sources next to this script.
#
#   bash test/fixtures/build.sh <output folder> [java] [dotnet] [native]
#
# java:   fixture.jar and classes/ (javac, jar); dex/classes.dex too when the runner
#         has an Android SDK (d8).
# dotnet: dotnet/Fixture.dll (dotnet build) and single/Fixture[.exe], a
#         framework-dependent single-file bundle (dotnet publish).
# native: hello, a small C program (gcc).
# A part whose compiler is missing fails the script.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
shift
if [ "$#" -eq 0 ]; then set -- java dotnet; fi
mkdir -p "$out"
out="$(cd "$out" && pwd)"

for part in "$@"; do
  case "$part" in
    java)
      rm -rf "$out/classes" "$out/dex"
      mkdir -p "$out/classes"
      javac --release 17 -d "$out/classes" "$here/java/demo/Main.java"
      jar --create --file "$out/fixture.jar" --main-class demo.Main -C "$out/classes" .
      sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
      if [ -n "$sdk" ] && command -v cygpath > /dev/null; then sdk="$(cygpath -u "$sdk")"; fi
      if [ -n "$sdk" ] && [ -d "$sdk/build-tools" ]; then
        bt="$(ls -d "$sdk"/build-tools/* | sort | tail -n 1)"
        platform="$(ls -d "$sdk"/platforms/android-* 2> /dev/null | sort | tail -n 1 || true)"
        mkdir -p "$out/dex"
        if [ -n "$platform" ] && [ -f "$platform/android.jar" ]; then
          java -cp "$bt/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 --lib "$platform/android.jar" --output "$out/dex" "$out/fixture.jar"
        else
          java -cp "$bt/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 --output "$out/dex" "$out/fixture.jar"
        fi
        echo "DEX built with $(basename "$bt") d8"
      else
        echo "::warning::No Android SDK on this runner: the DEX and APK fixtures were not built."
      fi
      ;;
    dotnet)
      dotnet build "$here/dotnet/Fixture.csproj" -c Release -o "$out/dotnet" --nologo
      dotnet publish "$here/dotnet/Fixture.csproj" -c Release --use-current-runtime --self-contained false \
        -p:PublishSingleFile=true -o "$out/single" --nologo
      ;;
    native)
      gcc -O0 -o "$out/hello" "$here/native/hello.c"
      ;;
    *)
      echo "unknown part: $part" >&2
      exit 2
      ;;
  esac
done
ls -R "$out" | head -n 80