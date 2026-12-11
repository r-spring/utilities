#!/usr/bin/env bash
# Build a small .NET for Android app (release APK) for the integration test: its
# assemblies end up compressed in an assembly store wrapped in a shared library, as
# .NET for Android ships them. Needs the .NET SDK, Java 17+ and the Android SDK.
#
#   bash test/fixtures/mobile/dotnet-android.sh <out>
#
# Writes <out>/dotnet.apk and <out>/dotnet-version.txt.
set -euo pipefail

out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"

dotnet workload install android --skip-sign-check
dotnet new android -n DecompilatorFixture -o "$work/app"
cp "$here/dotnet-android/MainActivity.cs" "$work/app/MainActivity.cs"
dotnet build "$work/app/DecompilatorFixture.csproj" -c Release -p:RuntimeIdentifiers=android-arm64 \
  -p:AndroidSdkDirectory="${ANDROID_HOME:-$ANDROID_SDK_ROOT}" -p:JavaSdkDirectory="$JAVA_HOME" --nologo
apk="$(find "$work/app/bin/Release" -name '*-Signed.apk' | head -n 1)"
if [ -z "$apk" ]; then
  echo "::error::no signed APK was built"
  exit 1
fi
cp "$apk" "$out/dotnet.apk"
{ dotnet --version; dotnet workload list; } > "$out/dotnet-version.txt"
unzip -l "$out/dotnet.apk" | grep -E 'lib/|\.dll|assembl' | head -n 40
