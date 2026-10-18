#!/bin/sh
# Create or recreate the server on Unraid (plain `docker run`, no compose plugin needed). Safe to re-run:
# data, the admin token and the library survive. Run it on the Unraid box:  sh deploy/unraid.sh
# Image: a published one (HMP_IMAGE=ghcr.io/OWNER/nerdflix-server:<tag>) or one loaded with
#   docker save nerdflix-server | ssh root@<unraid> docker load
set -eu
IMAGE=${HMP_IMAGE:-nerdflix-server:latest}
APP=${APP_DIR:-/mnt/user/appdata/nerdflix}
HLS=${HLS_DIR:-/mnt/cache/appdata/nerdflix/hls}   # transcode segments: SSD cache, not docker.img and not RAM
MEDIA=${MEDIA_DIR:-/mnt/user/Media}
PORT=${PORT:-8090}
IP=${PUBLIC_IP:-$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')}

UP=${UPLOADS_DIR:-$MEDIA/Uploads}   # writable island inside the read-only media mount: the web Upload button writes here
mkdir -p "$APP/data" "$HLS" "$UP"
chown 1000:1000 "$APP/data" "$HLS" "$UP"   # the container runs as uid 1000 (node)
if [ ! -s "$APP/admin_token" ]; then
  head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' > "$APP/admin_token"; chmod 600 "$APP/admin_token"
  echo "New admin token (also in $APP/admin_token): $(cat "$APP/admin_token")"
fi

docker rm -f nerdflix >/dev/null 2>&1 || true
# /dev/dri: AMD/Intel GPU transcoding (VAAPI); remove the line on a box without one, the server falls back to software.
docker run -d --name nerdflix --restart unless-stopped --memory "${SERVER_MEM:-2g}" -p "$PORT:8080" \
  $([ -f "$APP/server.env" ] && echo "--env-file $APP/server.env") \
  -e ADMIN_TOKEN="$(cat "$APP/admin_token")" -e TMDB_API_KEY="${TMDB_API_KEY:-}" \
  -e DB_PATH=/data/library.db -e DATA_DIR=/data -e MEDIA_ROOT=/media -e HLS_DIR=/hls \
  -e GHCR_TOKEN="$(cat "$APP/ghcr_token" 2>/dev/null || true)" \
  -e PUBLIC_URL="http://$IP:$PORT" -e HW_ENCODER="${HW_ENCODER:-auto}" \
  -v "$APP/data:/data" -v "$HLS:/hls" -v "$MEDIA:/media:${MEDIA_MODE:-ro}" -v "$UP:/media/Uploads" \
  --cap-add SYS_ADMIN --device /dev/fuse --device /dev/dri --security-opt apparmor:unconfined "$IMAGE" >/dev/null
sleep 15
docker ps --filter name=nerdflix --format '{{.Status}}'
docker logs nerdflix 2>&1 | grep -i "encoder"
echo "http://$IP:$PORT"
