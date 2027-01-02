#!/bin/bash
# Turn a fresh Debian 13 (no desktop) into a Nerdflix device: power on, see Nerdflix full screen. See nerdflix-os/README.md.
#   sudo bash nerdflix-os/install.sh                       library and screen on this machine
#   sudo bash nerdflix-os/install.sh --server http://IP:PORT   screen only, for a server you already have
# Safe to re-run: that is the upgrade path. The library, the admin code and the browser sign-in survive.
set -euo pipefail
umask 022

usage() {
  cat <<'USAGE'
Usage: install.sh [--server URL] [--media DIR] [--share] [--image REF] [--web DIR]
  --server URL  only show an existing Nerdflix server; do not run one here
  --media DIR   folder with movies, shows and music (default /srv/media)
  --share       let other devices on your network use the server on this machine
  --image REF   server image to take the program from
  --web DIR     use these web files instead of the ones in the image
USAGE
}
die() { echo "error: $*" >&2; exit 1; }

URL='' MEDIA=/srv/media BIND=127.0.0.1 IMAGE=ghcr.io/siskomx/nerdflix-server:latest WEB=''
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
while [ $# -gt 0 ]; do
  case $1 in
    --server|--media|--image|--web) [ $# -ge 2 ] || die "$1 needs a value" ;;&
    --server) URL=$2; shift 2 ;;
    --media) MEDIA=$2; shift 2 ;;
    --image) IMAGE=$2; shift 2 ;;
    --web) WEB=$2; shift 2 ;;
    --share) BIND=0.0.0.0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done
# These values end up in files that systemd reads, so keep them to plain characters.
[ -z "$URL" ] || [[ $URL =~ ^https?://[][A-Za-z0-9.:-]+/?$ ]] || die "--server must look like http://nerdflix.local:8080"
[[ $MEDIA =~ ^/[^\"\\%\$[:cntrl:]]*$ ]] || die "--media must be a full path without quotes, \$, % or backslashes"
[ -z "$WEB" ] || [ -f "$WEB/index.html" ] || die "--web $WEB holds no index.html"
[ -f "$HERE/home-button/home.js" ] || die "home-button is missing next to this script"
[ "$(id -u)" = 0 ] || die "run this with sudo"
# shellcheck disable=SC1091
. /etc/os-release
if [ "$ID" != debian ] || [ "${VERSION_ID:-0}" -lt 13 ]; then die "this needs Debian 13 or newer"; fi
if [ -e /etc/systemd/system/display-manager.service ]; then
  die "a desktop is installed here, and both would fight over the screen. Start from a Debian install with no desktop selected."
fi

LOCAL=1; [ -z "$URL" ] || LOCAL=''
URL=${URL:-http://127.0.0.1:8080}; URL=${URL%/}

echo "==> Installing packages"
packages=(labwc squeekboard librsvg2-common dconf-cli dconf-gsettings-backend chromium chromium-sandbox curl dbus-user-session libpam-systemd pipewire pipewire-pulse wireplumber
  fonts-noto-core fonts-noto-color-emoji mesa-va-drivers)
[ "$(dpkg --print-architecture)" != amd64 ] || packages+=(intel-media-va-driver i965-va-driver)
[ -z "$LOCAL" ] || packages+=(ffmpeg skopeo jq)
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -qy --no-install-recommends "${packages[@]}"

id nerdflix-kiosk >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/nerdflix-kiosk --shell /usr/sbin/nologin nerdflix-kiosk
install -d /etc/nerdflix

if [ -n "$LOCAL" ]; then
  echo "==> Fetching the Nerdflix server from $IMAGE"
  work=$(mktemp -d /var/tmp/nerdflix.XXXXXX); trap 'rm -rf "$work"' EXIT
  mkdir "$work/image" "$work/root"
  skopeo copy -q "docker://$IMAGE" "dir:$work/image"
  # Layers apply in order, so a later copy of a file wins.
  for digest in $(jq -r '.layers[].digest' "$work/image/manifest.json"); do
    layer=$work/image/${digest#sha256:}
    tar -tf "$layer" > "$work/list"
    grep -E '^(usr/local/bin/nerdflix-server$|web/)' "$work/list" > "$work/wanted" || continue
    tar -xf "$layer" -C "$work/root" --no-same-owner --no-recursion -T "$work/wanted"
  done
  if [ ! -f "$work/root/usr/local/bin/nerdflix-server" ] || [ ! -f "$work/root/web/index.html" ]; then die "$IMAGE holds no Nerdflix server"; fi
  if ldd "$work/root/usr/local/bin/nerdflix-server" | grep -q 'not found'; then die "the server in $IMAGE does not run on this Debian"; fi

  id nerdflix >/dev/null 2>&1 || useradd --system --home-dir /var/lib/nerdflix --shell /usr/sbin/nologin nerdflix
  usermod -aG video,render nerdflix   # GPU transcoding
  # Swap in the new version whole, so a failed copy never leaves half of each.
  rm -rf /opt/nerdflix.new /opt/nerdflix.old
  install -d /opt/nerdflix.new
  install -m 755 "$work/root/usr/local/bin/nerdflix-server" /opt/nerdflix.new/
  cp -r "${WEB:-$work/root/web}" /opt/nerdflix.new/web
  chmod -R u=rwX,go=rX /opt/nerdflix.new
  [ ! -e /opt/nerdflix ] || mv /opt/nerdflix /opt/nerdflix.old
  mv /opt/nerdflix.new /opt/nerdflix
  rm -rf /opt/nerdflix.old

  [ -d "$MEDIA" ] || install -d -m 755 "$MEDIA"
  if [ ! -s /etc/nerdflix/admin_token ]; then
    # Typed once by hand, so no look-alike characters. 16 of 31 characters is about 79 bits.
    code=$(LC_ALL=C tr -dc 'a-hjkmnp-z2-9' < <(head -c 4096 /dev/urandom) | head -c 16)
    (umask 077; echo "${code:0:4}-${code:4:4}-${code:8:4}-${code:12:4}" > /etc/nerdflix/admin_token)
  fi
  (umask 077; cat > /etc/nerdflix/server.env <<ENV
# Written by install.sh. Put your own settings (TMDB_API_KEY=...) in local.env next to this file.
ADMIN_TOKEN=$(cat /etc/nerdflix/admin_token)
BIND=$BIND
PORT=8080
DB_PATH=/var/lib/nerdflix/library.db
DATA_DIR=/var/lib/nerdflix
HLS_DIR=/var/cache/nerdflix
WEB_DIR=/opt/nerdflix/web
MEDIA_ROOT="$MEDIA"
ENV
  )
  cat > /etc/systemd/system/nerdflix-server.service <<'UNIT'
[Unit]
Description=Nerdflix server
After=network.target local-fs.target

[Service]
User=nerdflix
EnvironmentFile=/etc/nerdflix/server.env
EnvironmentFile=-/etc/nerdflix/local.env
ExecStart=/opt/nerdflix/nerdflix-server
StateDirectory=nerdflix
StateDirectoryMode=0700
CacheDirectory=nerdflix
Restart=always
RestartSec=3
# The screen stays smooth while the server converts a film.
Nice=5
NoNewPrivileges=yes
ProtectSystem=full
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT
fi

echo "==> Setting up the screen"
echo "NERDFLIX_URL=$URL" > /etc/nerdflix/kiosk.env
install -d /etc/nerdflix/labwc /usr/local/lib/nerdflix
# Without entries of its own, labwc adds its default shortcuts (open a terminal, close the window) and a desktop menu with Exit.
cat > /etc/nerdflix/labwc/rc.xml <<'XML'
<?xml version="1.0"?>
<labwc_config>
  <core><decoration>server</decoration></core>
  <keyboard><keybind key="XF86Launch9"><action name="None"/></keybind></keyboard>
  <mouse><context name="Client"><mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind></context></mouse>
  <windowRules><windowRule identifier="*" serverDecoration="no"><action name="Maximize"/></windowRule></windowRules>
</labwc_config>
XML
cat > /usr/local/lib/nerdflix/kiosk <<'KIOSK'
#!/bin/bash
# Runs inside labwc: the on-screen keyboard and the browser. When the browser ends, so does the session, and systemd starts it again.
squeekboard >/dev/null 2>&1 &
for _ in $(seq 60); do
  curl -fsS -m 2 -o /dev/null "$NERDFLIX_URL/api/health" 2>/dev/null && break
  sleep 1
done
rm -f "$HOME"/browser/Singleton*   # left behind by a power cut
# A borderless app window, not --kiosk: a full-screen window would cover the on-screen keyboard.
exec chromium --app="$NERDFLIX_URL/?device" --load-extension=/usr/local/lib/nerdflix/home-button --start-maximized --ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3 \
  --touch-events=enabled --user-data-dir="$HOME/browser" --password-store=basic \
  --no-first-run --no-default-browser-check --hide-crash-restore-bubble --noerrdialogs \
  --disable-features=Translate --autoplay-policy=no-user-gesture-required
KIOSK
rm -rf /usr/local/lib/nerdflix/home-button
cp -r "$HERE/home-button" /usr/local/lib/nerdflix/home-button
sed -i "s|@NERDFLIX_URL@|$URL|" /usr/local/lib/nerdflix/home-button/*.js
chmod -R u=rwX,go=rX /usr/local/lib/nerdflix/home-button
cat > /usr/local/lib/nerdflix/session <<'SESSION'
#!/bin/bash
# Starts the screen. Some old graphics drivers crash at once; then draw without the graphics chip instead of leaving the screen black.
run=(labwc -C /etc/nerdflix/labwc -S /usr/local/lib/nerdflix/kiosk)
"${run[@]}"
code=$?
if [ $code -lt 128 ] || [ $SECONDS -gt 15 ]; then exit $code; fi
echo "The graphics driver crashed (code $code). Using software drawing."
WLR_RENDERER=pixman exec "${run[@]}"
SESSION
chmod 755 /usr/local/lib/nerdflix/kiosk /usr/local/lib/nerdflix/session
install -d /etc/chromium/policies/managed
cat > /etc/chromium/policies/managed/nerdflix.json <<'POLICY'
{ "PasswordManagerEnabled": false, "AutofillAddressEnabled": false, "AutofillCreditCardEnabled": false, "TranslateEnabled": false, "BrowserSignin": 0 }
POLICY
# The on-screen keyboard only appears by itself when this accessibility setting is on.
install -d /etc/dconf/profile /etc/dconf/db/nerdflix.d
printf 'user-db:user\nsystem-db:nerdflix\n' > /etc/dconf/profile/nerdflix
printf '[org/gnome/desktop/a11y/applications]\nscreen-keyboard-enabled=true\n' > /etc/dconf/db/nerdflix.d/keyboard
dconf update
cat > /etc/systemd/system/nerdflix-kiosk.service <<'UNIT'
[Unit]
Description=Nerdflix on the screen
After=systemd-user-sessions.service dbus.service systemd-logind.service nerdflix-server.service plymouth-quit.service
StartLimitIntervalSec=0

[Service]
User=nerdflix-kiosk
PAMName=login
TTYPath=/dev/tty1
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
StandardInput=tty-fail
StandardOutput=journal
StandardError=journal
UtmpIdentifier=tty1
UtmpMode=user
EnvironmentFile=/etc/nerdflix/kiosk.env
EnvironmentFile=-/etc/nerdflix/kiosk-local.env
Environment=XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=labwc:wlroots DCONF_PROFILE=nerdflix
WorkingDirectory=~
ExecStart=/usr/local/lib/nerdflix/session
Restart=always
RestartSec=2

[Install]
WantedBy=graphical.target
UNIT
# A tablet's power button should sleep, not shut down. Holding it still powers off.
install -d /etc/systemd/logind.conf.d
printf '[Login]\nHandlePowerKey=suspend\n' > /etc/systemd/logind.conf.d/nerdflix.conf

systemctl daemon-reload 2>/dev/null || true   # not running while an image is being built
if [ -n "$LOCAL" ]; then
  systemctl enable nerdflix-server.service
elif [ -e /etc/systemd/system/nerdflix-server.service ]; then
  systemctl disable nerdflix-server.service   # switched to screen only; its library stays on disk
fi
systemctl mask getty@tty1   # the text login that would otherwise take this screen; Ctrl+Alt+F2 still has one
systemctl enable nerdflix-kiosk.service
systemctl set-default graphical.target

echo
echo "Done. Restart to begin:  sudo reboot"
if [ -n "$LOCAL" ]; then
  echo "Sign in once with this admin code:  $(cat /etc/nerdflix/admin_token)"
  echo "(also in /etc/nerdflix/admin_token)"
  echo "Put media in $MEDIA, then add it in Settings > Libraries."
  runuser -u nerdflix -- test -r "$MEDIA" -a -x "$MEDIA" ||
    echo "warning: the server cannot read $MEDIA. Allow the user 'nerdflix' to read it, or move your media to /srv/media."
fi
