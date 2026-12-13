#!/bin/sh
# Run only inside a throwaway image with docker run --network none.
set -eu
test -e /.dockerenv
test "$(ls /sys/class/net)" = lo
work=$(mktemp -d)
cd "$work"
export DB_PATH="$work/library.db" DATA_DIR="$work" MEDIA_ROOT="$work/media"
export BIND=127.0.0.1 PORT=8080 ADMIN_TOKEN=local-test-only HW_ENCODER=off
export CLOUDFLARED="$work/cloud-fixture" TAILSCALE="$work/cli-fixture" TAILSCALED="$work/daemon-fixture"
mkdir media
mkdir direct
export DIRECT_HOSTNAME=fixture.example.invalid DIRECT_CF_TOKEN=offline-only DIRECT_PORTMAP=0 DIRECT_BIND=127.0.0.1
printf 'production\n' > direct/mode.txt
openssl req -x509 -newkey rsa:2048 -nodes -days 60 -subj "/CN=$DIRECT_HOSTNAME" \
  -addext "subjectAltName=DNS:$DIRECT_HOSTNAME" -keyout direct/key.pem -out direct/cert.pem 2>/dev/null
https() {
  curl --max-time 5 --tlsv1.3 --noproxy '*' --cacert direct/cert.pem \
    --resolve "$DIRECT_HOSTNAME:8443:127.0.0.1" -sS "$@" "https://$DIRECT_HOSTNAME:8443/api/health"
}
cat >cloud-fixture <<'SCRIPT'
#!/bin/sh
set -eu
test "$1" = tunnel
case "$3" in
  --url) test "$4" = http://127.0.0.1:8080
         echo https://fixture.trycloudflare.com >&2 ;;
  run) test "$TUNNEL_TOKEN" = disposable-fixture-token ;;
  *) exit 2 ;;
esac
echo "Registered tunnel connection" >&2
exec sleep 90
SCRIPT
cat >daemon-fixture <<'SCRIPT'
#!/bin/sh
test "$1" = "--tun=userspace-networking" || exit 1
exec sleep 90
SCRIPT
cat >cli-fixture <<'SCRIPT'
#!/bin/sh
set -eu
test "$1" = --socket
case "$3" in
  status) echo '{"BackendState":"Running","Self":{"DNSName":"fixture.example.invalid.","TailscaleIPs":["100.64.0.2"]}}' ;;
  up) touch up ;;
  serve) test -f up && test "$6" = http://127.0.0.1:8080 && touch served ;;
  logout|down) exit 0 ;;
  *) exit 1 ;;
esac
SCRIPT
chmod +x ./*-fixture
api() {
  curl -fsS --max-time 10 -H "Authorization: Bearer $ADMIN_TOKEN" -X "$1" "http://127.0.0.1:8080/api/$2" \
    ${3:+-H} ${3:+"Content-Type: application/json"} ${3:+--data} ${3:+"$3"}
}
start() {
  nerdflix-server >server.log 2>&1 &
  pid=$!
  for n in $(seq 1 80); do
    if api GET health 2>/dev/null | grep -q '"ok":true'; then return; fi
    sleep .2
  done
  cat server.log
  exit 1
}
stop() { kill -TERM "$pid"; wait "$pid"; }
connected() {
  for n in $(seq 1 50); do
    if api GET tunnel | grep -q '"connected":true' && test -e served; then return; fi
    sleep .2
  done
  echo "simulated providers failed to come online" >&2
  exit 1
}
start
https --retry 5 --retry-connrefused --retry-delay 1 -f | grep -q '"ok":true'
test "$(https -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null -w '%{http_code}')" = 403
echo "Direct TLS 1.3, cached certificate and listener policy passed"
api POST tailscale '{}' >/dev/null
api POST tunnel '{"mode":"quick"}' >/dev/null
connected
api GET tunnel | grep -q 'https://fixture.trycloudflare.com'
api GET tailscale | grep -q 'https://fixture.example.invalid'
api POST tunnel '{"mode":"token","token":"disposable-fixture-token"}' >/dev/null
stop
rm -f ./served ./up
start
connected
api GET tunnel | grep -q '"hasToken":true'
api DELETE tunnel >/dev/null
api DELETE tunnel/token >/dev/null
api GET tunnel | grep -q '"hasToken":false'
api DELETE tailscale >/dev/null
stop
start
api GET tunnel | grep -q '"running":false'
api GET tailscale | grep -q '"state":"off"'
stop
echo "Simulated tunnel and Tailscale start, restart, token removal and shutdown passed"
