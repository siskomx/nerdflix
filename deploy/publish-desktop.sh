#!/bin/sh
# Publish the Windows installer so the desktop app offers an update on start.
#   sh deploy/publish-desktop.sh root@<unraid> path/to/Nerdflix.Setup.<version>.exe
# Bump "version" in server-rust/Cargo.toml first: the app updates only when the server's version is higher.
set -eu
HOST=${1:?usage: publish-desktop.sh user@host installer.exe}
FILE=${2:?usage: publish-desktop.sh user@host installer.exe}
APPDATA=${APP_DIR:-/mnt/user/appdata/nerdflix}
V=$(sed -n 's/^version = "\(.*\)"/\1/p' server-rust/Cargo.toml | head -1)
ssh "$HOST" "mkdir -p $APPDATA/data/apps && chown 1000:1000 $APPDATA/data/apps"
scp -q "$FILE" "$HOST:$APPDATA/data/apps/desktop.exe"
SUM=$(sha256sum "$FILE" | cut -d" " -f1)
printf '{"version":"%s","sha256":"%s"}' "$V" "$SUM" | ssh "$HOST" "cat > $APPDATA/data/apps/desktop.json"
echo "published desktop $V"
