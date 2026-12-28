#!/usr/bin/env bash
# Build dist/TelegramCloudGallery.apk-style Android app (dist/CloudGallery.apk) without Android Studio.
# The app is a WebView of https://moneshteja.github.io/telegram-cloud-gallery/,
# so it needs no page bundle in android/assets.
#
# Needs:
#   - JDK 17 or newer (java, javac, keytool on PATH or JAVA_HOME set)
#   - Android SDK with "platforms;android-34" and "build-tools;34.0.0"
#     Set ANDROID_SDK_ROOT or ANDROID_HOME to the SDK folder.
#
# Output: dist/CloudGallery.apk
#
# Signing (optional, for release builds):
#   ANDROID_SIGNING_KEYSTORE            path to a .jks/.keystore file
#   ANDROID_SIGNING_KEYSTORE_BASE64     base64 of the keystore (used in CI)
#   ANDROID_SIGNING_KEYSTORE_PASSWORD   keystore + key password
#   ANDROID_SIGNING_KEY_ALIAS           key alias (default: cloudgallery)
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
KS_ALIAS="${ANDROID_SIGNING_KEY_ALIAS:-cloudgallery}"
# Signing key comes from the environment so the private key is never committed.
# Set ANDROID_SIGNING_KEYSTORE (path) or ANDROID_SIGNING_KEYSTORE_BASE64 (base64
# content) plus ANDROID_SIGNING_KEYSTORE_PASSWORD. If none is set, a throwaway
# dev key is generated and a warning is printed; do not ship that APK.
KS_PASS="${ANDROID_SIGNING_KEYSTORE_PASSWORD:-}"
if [ -n "${ANDROID_SIGNING_KEYSTORE_BASE64:-}" ]; then
  KS="$KS_DIR/cloudgallery.ci.jks"
  printf '%s' "$ANDROID_SIGNING_KEYSTORE_BASE64" | base64 -d > "$KS"
elif [ -n "${ANDROID_SIGNING_KEYSTORE:-}" ]; then
  KS="$ANDROID_SIGNING_KEYSTORE"
else
  KS="$KS_DIR/cloudgallery.jks"
fi
APP_ID="com.cloudgallery.app"

if [ "${CI:-}" = "true" ] && [ -z "${ANDROID_SIGNING_KEYSTORE_BASE64:-}" ] && [ -z "${ANDROID_SIGNING_KEYSTORE:-}" ]; then
  echo "No signing key configured (ANDROID_SIGNING_KEYSTORE / ANDROID_SIGNING_KEYSTORE_BASE64). Skipping APK build."
  echo "Add those secrets to build and ship the APK."
  exit 0
fi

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

if [ ! -f "$KS" ]; then
  if [ -z "$KS_PASS" ]; then
    # No key supplied: generate a throwaway dev key so local builds still work.
    KS_PASS="cloudgallery-dev"
    echo "WARNING: no signing key supplied; generating a throwaway dev key." >&2
    echo "WARNING: APKs signed with this key cannot be updated in place and must not be shipped." >&2
    keytool -genkeypair -v \
      -keystore "$KS" \
      -storepass "$KS_PASS" \
      -keypass "$KS_PASS" \
      -alias "$KS_ALIAS" \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -dname "CN=Telegram Cloud Gallery (dev), O=Telegram Cloud Gallery, C=US" >/dev/null
  else
    echo "ERROR: signing key file not found: $KS" >&2
    exit 1
  fi
fi

echo "== signing"
"$BT/apksigner" sign \
  --ks "$KS" \
  --ks-key-alias "$KS_ALIAS" \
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
