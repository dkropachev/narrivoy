#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${ANDROID_UPLOAD_KEYSTORE_BASE64:?Set the release environment signing key}"
: "${ANDROID_UPLOAD_STORE_PASSWORD:?Set the release environment signing password}"
: "${ANDROID_UPLOAD_KEY_ALIAS:?Set the release environment key alias}"
: "${RUNNER_TEMP:?Set the release runner temporary directory}"
export JAVA_HOME="${JAVA_HOME_17_X64:?Java 17 is required}"
export PATH="$JAVA_HOME/bin:$PATH"

keystore=$(mktemp "$RUNNER_TEMP/narrivoy-upload.XXXXXX")
trap 'rm -f -- "$keystore"' EXIT
printf '%s' "$ANDROID_UPLOAD_KEYSTORE_BASE64" | base64 --decode > "$keystore"
unset ANDROID_UPLOAD_KEYSTORE_BASE64
export ANDROID_UPLOAD_KEYSTORE="$keystore"

android/gradlew -p android --no-daemon --no-configuration-cache \
  :app:lintProductionRelease :app:bundleProductionRelease :app:assembleProductionRelease

bundle=android/app/build/outputs/bundle/productionRelease/app-production-release.aab
apk=android/app/build/outputs/apk/production/release/app-production-release.apk
zipalign="$ANDROID_HOME/build-tools/36.0.0/zipalign"
apksigner="$ANDROID_HOME/build-tools/36.0.0/apksigner"
verification=$(jarsigner -verify "$bundle")
printf '%s\n' "$verification" | grep -Fxq 'jar verified.'
"$apksigner" verify "$apk"
"$zipalign" -c -P 16 4 "$apk"
