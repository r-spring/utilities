#!/usr/bin/env bash
# Build a small Flutter app (release APK, arm64) for the Flutter integration test, with a
# pinned Flutter SDK. Linux only; needs Java 17+ and the Android SDK (ANDROID_HOME).
#
#   bash test/fixtures/mobile/flutter.sh <out>
#
# Writes <out>/flutter.apk and <out>/flutter-version.json (flutter --version --machine).
set -euo pipefail

out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
work="$(mktemp -d)"

# Flutter 3.50.3 stable. SHA-256 from Flutter's releases_linux.json (vendor checksum).
version=3.50.3
sha256=2e33e549e2dc61593bad95296ca55da2bae072c2d84e9c010d80a982037364ce
curl -fsSL --retry 3 -o "$work/flutter.tar.xz" "https://storage.googleapis.com/flutter_infra_release/releases/stable/linux/flutter_linux_${version}-stable.tar.xz"
echo "$sha256  $work/flutter.tar.xz" | sha256sum -c -
tar -xJf "$work/flutter.tar.xz" -C "$work"
export PATH="$work/flutter/bin:$PATH"
git config --global --add safe.directory "$work/flutter"

flutter --disable-analytics > /dev/null
flutter config --no-cli-animations > /dev/null
flutter create --project-name decompilator_fixture --org dev.decompilator --platforms android "$work/app"
cp -R "$here/flutter/lib/." "$work/app/lib/"
(cd "$work/app" && flutter build apk --release --target-platform android-arm64)
cp "$work/app/build/app/outputs/flutter-apk/app-release.apk" "$out/flutter.apk"
flutter --version --machine > "$out/flutter-version.json"
cat "$out/flutter-version.json"
