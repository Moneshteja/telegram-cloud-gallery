#!/usr/bin/env bash
# Build dist/CloudGallery.apk without Android Studio.
#
# Needs:
#   - JDK 17 or newer (java, javac, keytool on PATH or JAVA_HOME set)
#   - Android SDK with "platforms;android-34" and "build-tools;34.0.0"
#     Set ANDROID_SDK_ROOT or ANDROID_HOME to the SDK folder.
#
# Output: dist/CloudGallery.apk
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"
BT_VERSION="${BUILD_TOOLS_VERSION:-34.0.0}"
BT="$SDK/build-tools/$BT_VERSION"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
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
  echo "Need platforms;android-34 and build-tools;$BT_VERSION (sdkmanager)." >&2
  exit 1
fi

rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$OUT" "$KS_DIR"

if command -v npm >/dev/null 2>&1; then
  echo "== bundling the phone app (mobile/ -> android/assets)"
  (cd "$ROOT" && npm run build:mobile)
fi

if [ ! -f "$HERE/assets/app.js" ] || [ ! -f "$HERE/assets/index.html" ]; then
  echo "android/assets is missing the app bundle. Run: npm install && npm run build:mobile" >&2
  exit 1
fi

echo "== compiling resources"
"$BT/aapt2" compile --dir "$HERE/res" -o "$BUILD/res.zip"
"$BT/aapt2" link \
  -o "$BUILD/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$HERE/AndroidManifest.xml" \
  -A "$HERE/assets" \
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
  echo "== creating signing key ($KS)"
  keytool -genkeypair -v \
    -keystore "$KS" \
    -storepass "$KS_PASS" \
    -keypass "$KS_PASS" \
    -alias cloudgallery \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Cloud Gallery, O=Cloud Gallery, C=US" >/dev/null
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
