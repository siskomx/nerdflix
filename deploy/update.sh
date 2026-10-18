#!/bin/sh
# Pull the newest image and recreate the container if it changed. Run by hand or from cron on Unraid:
#   sh deploy/update.sh        (needs `docker login ghcr.io` once for a private package)
set -eu
IMG=${HMP_IMAGE_REPO:-ghcr.io/OWNER/nerdflix-server}
cd "$(dirname "$0")"
before=$(docker image inspect -f '{{.Id}}' "$IMG:latest" 2>/dev/null || true)
docker pull -q "$IMG:latest" >/dev/null
[ "$before" = "$(docker image inspect -f '{{.Id}}' "$IMG:latest")" ] && { echo "up to date"; exit 0; }
HMP_IMAGE="$IMG:latest" sh ./unraid.sh
# Each release leaves the previous image untagged; drop those so the docker volume doesn't fill up.
docker image prune -f >/dev/null 2>&1 || true
