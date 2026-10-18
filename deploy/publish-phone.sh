#!/bin/sh
# Publish the built phone APK so the app offers an update (and the APK can be installed from <server>/api/app/phone.apk).
#   (cd android-mobile && JAVA_HOME=<jdk17> ./gradlew assembleRelease) && sh deploy/publish-phone.sh root@<unraid>
# Bump versionCode/versionName in android-mobile/app/build.gradle.kts first.
set -eu
HOST=${1:?usage: publish-phone.sh user@host}
APPDATA=${APP_DIR:-/mnt/user/appdata/nerdflix}
G=android-mobile/app/build.gradle.kts
CODE=$(sed -n 's/.*versionCode = \([0-9]*\).*/\1/p' "$G"); NAME=$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' "$G")
ssh "$HOST" "mkdir -p $APPDATA/data/apps && chown 1000:1000 $APPDATA/data/apps"
scp -q android-mobile/app/build/outputs/apk/release/app-release.apk "$HOST:$APPDATA/data/apps/phone.apk"
printf '{"versionCode":%s,"versionName":"%s"}' "$CODE" "$NAME" | ssh "$HOST" "cat > $APPDATA/data/apps/phone.json"
echo "published phone $NAME (code $CODE)"
