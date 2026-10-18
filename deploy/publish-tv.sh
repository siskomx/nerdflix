#!/bin/sh
# Publish the built TV APK to the server so TVs offer an in-app update (no adb walk to the TV).
#   (cd android-tv && JAVA_HOME=<jdk17> ./gradlew assembleRelease) && sh deploy/publish-tv.sh root@<unraid>
# Bump versionCode/versionName in android-tv/app/build.gradle.kts first: TVs update only when versionCode is higher.
set -eu
HOST=${1:?usage: publish-tv.sh user@host}
APPDATA=${APP_DIR:-/mnt/user/appdata/nerdflix}
G=android-tv/app/build.gradle.kts
CODE=$(sed -n 's/.*versionCode = \([0-9]*\).*/\1/p' "$G"); NAME=$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' "$G")
ssh "$HOST" "mkdir -p $APPDATA/data/apps && chown 1000:1000 $APPDATA/data/apps"
scp -q android-tv/app/build/outputs/apk/release/app-release.apk "$HOST:$APPDATA/data/apps/tv.apk"
printf '{"versionCode":%s,"versionName":"%s"}' "$CODE" "$NAME" | ssh "$HOST" "cat > $APPDATA/data/apps/tv.json"
echo "published TV $NAME (code $CODE)"
