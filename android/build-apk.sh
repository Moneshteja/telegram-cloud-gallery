#!/usr/bin/env bash
# Build dist/CloudGallery.apk without Android Studio.
# The app is a WebView of https://moneshteja.github.io/telegram-cloud-gallery/,
# so it needs no page bundle in android/assets.
#
# Needs:
#   - JDK 17 or newer (java, javac, keytool on PATH or JAVA_HOME set)
#   - Android SDK with a platform (android-34 or newer) and build-tools
#     Set ANDROID_SDK_ROOT or ANDROID_HOME to the SDK folder.
#
# Output: dist/CloudGallery.apk
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"
BT_VERSION="${BUILD_TOOLS_VERSION:-34.0.0}"
if [ ! -x "$SDK/build-tools/$BT_VERSION/aapt2" ]; then
  # Use the newest installed build-tools when the default one is not there.
  BT_VERSION="$(ls -1 "$SDK/build-tools" 2>/dev/null | sort -V | tail -1 || true)"
fi
BT="$SDK/build-tools/${BT_VERSION:-34.0.0}"
PLATFORM="android-34"
if [ ! -f "$SDK/platforms/$PLATFORM/android.jar" ]; then
  # Use the newest installed platform when android-34 is not there.
  PLATFORM="$(ls -1 "$SDK/platforms" 2>/dev/null | sort -V | tail -1 || true)"
  PLATFORM="${PLATFORM:-android-34}"
fi
ANDROID_JAR="$SDK/platforms/$PLATFORM/android.jar"
BUILD="$HERE/build"
OUT="$ROOT/dist"
KS_DIR="$HERE/keystore"
KS="$KS_DIR/cloudgallery.jks"
KS_PASS="cloudgallery"
APP_ID="com.cloudgallery.app"

if ! command -v javac >/dev/null 2>&1; then
  echo "javac not found. Install JDK 17 or newer." >&2
  exit 1
fi
if [ ! -x "$BT/aapt2" ] || [ ! -f "$ANDROID_JAR" ]; then
  echo "Android SDK parts missing under $SDK" >&2
  echo "Need a platform (android-34) and build-tools under $SDK (sdkmanager)." >&2
  exit 1
fi

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$OUT" "$KS_DIR"

echo "== compiling resources"
"$BT/aapt2" compile --dir "$HERE/res" -o "$BUILD/res.zip"
"$BT/aapt2" link \
  -o "$BUILD/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$HERE/AndroidManifest.xml" \
  --min-sdk-version 29 \
  --target-sdk-version 34 \
  --auto-add-overlay \
  --java "$BUILD/gen" \
  -R "$BUILD/res.zip"

echo "== compiling Java"
find "$HERE/java" "$BUILD/gen" -name '*.java' > "$BUILD/sources.txt"
javac --release 8 -Xlint:-options -classpath "$ANDROID_JAR" -d "$BUILD/classes" @"$BUILD/sources.txt"

echo "== building dex"
find "$BUILD/classes" -name '*.class' > "$BUILD/classes.txt"
"$BT/d8" --release --lib "$ANDROID_JAR" --min-api 26 --output "$BUILD/dex" $(cat "$BUILD/classes.txt")
(cd "$BUILD/dex" && zip -q "$BUILD/base.apk" classes.dex)

echo "== aligning"
"$BT/zipalign" -f -p 4 "$BUILD/base.apk" "$BUILD/aligned.apk"

if [ ! -f "$KS" ] && [ -f "$KS_DIR/cloudgallery.jks.b64" ]; then
  echo "== restoring signing key from cloudgallery.jks.b64"
  base64 -d "$KS_DIR/cloudgallery.jks.b64" > "$KS"
fi
if [ ! -f "$KS" ]; then
  echo "== creating signing key ($KS)"
  keytool -genkeypair -v \
    -keystore "$KS" \
    -storepass "$KS_PASS" \
    -keypass "$KS_PASS" \
    -alias cloudgallery \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Telegram Cloud Gallery, O=Telegram Cloud Gallery, C=US" >/dev/null
fi

echo "== signing"
"$BT/apksigner" sign \
  --ks "$KS" \
  --ks-key-alias cloudgallery \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --v4-signing-enabled false \
  --out "$OUT/CloudGallery.apk" \
  "$BUILD/aligned.apk"

"$BT/apksigner" verify --print-certs "$OUT/CloudGallery.apk" | head -4
echo "== built $OUT/CloudGallery.apk"
ls -lh "$OUT/CloudGallery.apk"
