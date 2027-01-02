#!/bin/bash
# Builds nerdflix-os_VERSION_amd64.deb: the server, the web app, the device program and everything in system/.
# The same package goes into the USB image and is what a running device installs to update itself.
#   nerdflix-os/package.sh [OUTPUT FOLDER]
set -euo pipefail
umask 022
here=$(cd "$(dirname "$0")" && pwd); repo=$(dirname "$here"); out=$(realpath -m "${1:-$repo/out}")
version=${VERSION:-$(sed -n 's/^version = "\(.*\)"/\1/p' "$repo/server-rust/Cargo.toml" | head -1)}

cargo build --release --locked --manifest-path "$repo/server-rust/Cargo.toml"
cargo build --release --locked --manifest-path "$here/device/Cargo.toml"

tree=$(mktemp -d); trap 'rm -rf "$tree"' EXIT
chmod 755 "$tree"
cp -r "$here/system/." "$tree/"
install -d "$tree/usr/bin" "$tree/usr/lib/nerdflix-os" "$tree/DEBIAN"
install -m 755 "$here/device/target/release/nerdflix-device" "$tree/usr/bin/"
install -m 755 "$repo/server-rust/target/release/nerdflix-server" "$tree/usr/lib/nerdflix-os/"
printf '#!/bin/sh\nexec /usr/bin/nerdflix-device bridge\n' > "$tree/usr/lib/nerdflix-os/bridge"
chmod 755 "$tree/usr/lib/nerdflix-os/bridge"
cp -r "$here/extension" "$tree/usr/lib/nerdflix-os/extension"
# The browser keeps running the background.js it knows, even after an update. Only another version and file name make it
# take the new one (see test/update.js).
(cd "$tree/usr/lib/nerdflix-os/extension"
  name=background-$(sha256sum background.js | cut -c1-12).js; mv background.js "$name"
  sed -i "s/background\.js/$name/; s/\"version\": \"1\"/\"version\": \"${version%%[!0-9.]*}\"/" manifest.json)
cp -r "$repo/web" "$tree/usr/share/nerdflix-os/web"
cp "$repo/web/icon-512.png" "$tree/usr/share/plymouth/themes/nerdflix/mark.png"
echo "$version" > "$tree/usr/share/nerdflix-os/version"
chmod -R u=rwX,go=rX "$tree/usr" "$tree/etc"

depends=(
  # screen
  labwc wob wlsunset wl-mirror squeekboard librsvg2-common chromium chromium-sandbox swayidle wlopm wlr-randr fonts-noto-core fonts-noto-color-emoji
  dconf-cli dconf-gsettings-backend libglib2.0-bin plymouth dbus-user-session libpam-systemd polkitd xkb-data
  # graphics and video
  mesa-va-drivers intel-media-va-driver i965-va-driver ffmpeg
  # sound and Bluetooth
  pipewire pipewire-pulse pipewire-bin wireplumber alsa-ucm-conf bluez libspa-0.2-bluetooth rfkill
  # network, drives, sensors, power
  network-manager network-manager-config-connectivity-debian nftables wpasupplicant wireless-regdb udisks2 exfatprogs ntfs-3g dosfstools iio-sensor-proxy brightnessctl
  systemd-zram-generator rsync efibootmgr fdisk e2fsprogs procps hostname curl ca-certificates unattended-upgrades
)
cat > "$tree/DEBIAN/control" <<CONTROL
Package: nerdflix-os
Version: $version
Architecture: amd64
Maintainer: siskomx <siskomx@users.noreply.github.com>
Section: video
Priority: optional
Depends: $(printf '%s, ' "${depends[@]}" | sed 's/, $//')
Description: Nerdflix on a device of its own
 Starts straight into Nerdflix, with touch controls for Wi-Fi, sound, screen, drives and updates.
CONTROL
cat > "$tree/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
[ "$1" = configure ] || exit 0
id nerdflix >/dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/nerdflix --shell /usr/sbin/nologin nerdflix
usermod -aG video,render nerdflix
id nerdflix-kiosk >/dev/null 2>&1 || useradd --system --user-group --create-home --home-dir /var/lib/nerdflix-kiosk --shell /usr/sbin/nologin nerdflix-kiosk
usermod -aG video,bluetooth,nerdflix nerdflix-kiosk
systemd-tmpfiles --create nerdflix-os.conf || true
dconf update
# The text login would otherwise take the first screen.
systemctl mask getty@tty1 >/dev/null 2>&1
systemctl enable nerdflix-firewall nerdflix-setup nerdflix-server nerdflix-screen nerdflix-update.timer srv-media-Drives.mount >/dev/null 2>&1
systemctl set-default graphical.target >/dev/null 2>&1
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl restart nerdflix-firewall || true
  systemctl restart nerdflix-setup
  systemctl start srv-media-Drives.mount || true
  systemctl restart nerdflix-server
fi
POSTINST
cat > "$tree/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e
[ "$1" = remove ] || exit 0
systemctl disable nerdflix-firewall nerdflix-setup nerdflix-server nerdflix-screen nerdflix-update.timer srv-media-Drives.mount >/dev/null 2>&1 || true
systemctl unmask getty@tty1 >/dev/null 2>&1 || true
PRERM
chmod 755 "$tree/DEBIAN/postinst" "$tree/DEBIAN/prerm"
mkdir -p "$out"
dpkg-deb --root-owner-group -Zxz --build "$tree" "$out/nerdflix-os_${version}_amd64.deb"
