#!/bin/sh
# Publish the Windows installer so the desktop app offers an update on start.
#   (cd desktop && npm run installer) && sh deploy/publish-desktop.sh root@<unraid>
# Bump "version" in desktop/package.json first: the app updates only when the server's version is higher.
set -eu
HOST=${1:?usage: publish-desktop.sh user@host}
APPDATA=${APP_DIR:-/mnt/user/appdata/nerdflix}
V=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' desktop/package.json | head -1)
ssh "$HOST" "mkdir -p $APPDATA/data/apps && chown 1000:1000 $APPDATA/data/apps"
scp -q "desktop/release/Nerdflix Setup $V.exe" "$HOST:$APPDATA/data/apps/desktop.exe"
SUM=$(sha256sum "desktop/release/Nerdflix Setup $V.exe" | cut -d" " -f1)
printf '{"version":"%s","sha256":"%s"}' "$V" "$SUM" | ssh "$HOST" "cat > $APPDATA/data/apps/desktop.json"
echo "published desktop $V"
