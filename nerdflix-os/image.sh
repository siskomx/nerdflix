#!/bin/bash
# Builds the USB image out of Debian and the nerdflix-os package. Needs root on Debian or Ubuntu, and these packages:
#   mmdebstrap dosfstools mtools gdisk e2fsprogs grub-common grub-efi-ia32-bin grub-pc-bin python3 curl xz-utils
#   sudo nerdflix-os/image.sh out/nerdflix-os_VERSION_amd64.deb [OUTPUT FOLDER]
# The image holds no secrets: each device makes its own on first start.
set -euo pipefail
umask 022
[ "$(id -u)" = 0 ] || { echo "run this with sudo" >&2; exit 1; }
package=$(realpath "${1:?name the nerdflix-os package}"); out=$(realpath -m "${2:-$(dirname "$package")}")
mirror=${MIRROR:-https://deb.debian.org/debian} security=${SECURITY_MIRROR:-https://deb.debian.org/debian-security}
work=$(mktemp -d "${TMPDIR:-/var/tmp}/nerdflix-os.XXXXXX"); trap 'rm -rf "$work"' EXIT
chmod 755 "$work"; system=$work/system

# Ubuntu's copy of the Debian keys is often older than Debian 13. The checksum is from Debian's signed package list.
curl -fsSL -o "$work/keys.deb" "$mirror/pool/main/d/debian-archive-keyring/debian-archive-keyring_2023.3+deb12u2_all.deb"
echo "f699e2f88dca05212f2a452b58475f2993cb6993dfbafb1d0205a3291eb8b4b8  $work/keys.deb" | sha256sum -c --quiet
dpkg-deb -x "$work/keys.deb" "$work/keys"
keys=$work/keys/usr/share/keyrings/debian-archive-keyring.gpg

extra=(
  linux-image-amd64 initramfs-tools zstd systemd-sysv systemd-repart systemd-timesyncd udev dbus kmod iproute2 tzdata debian-archive-keyring
  # Laptops need firmware from outside Debian main for Wi-Fi, graphics and sound.
  intel-microcode amd64-microcode firmware-iwlwifi firmware-realtek firmware-atheros firmware-brcm80211 firmware-mediatek
  firmware-intel-graphics firmware-amd-graphics firmware-intel-sound firmware-sof-signed firmware-misc-nonfree
)
cp "$package" "$work/nerdflix-os.deb"
mkdir "$work/boot"; ! id _apt >/dev/null 2>&1 || chown _apt "$work/boot"
cat > "$work/finish" <<'FINISH'
#!/bin/sh
# Runs inside the new system.
set -eu
export DEBIAN_FRONTEND=noninteractive
cat > /etc/apt/sources.list <<'SOURCES'
deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian trixie main contrib non-free non-free-firmware
deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian trixie-updates main contrib non-free non-free-firmware
deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://deb.debian.org/debian-security trixie-security main contrib non-free non-free-firmware
SOURCES
# On first start the system grows to fill the drive it was written to.
mkdir -p /etc/repart.d; printf '[Partition]\nType=root-x86-64\n' > /etc/repart.d/50-root.conf
printf 'LABEL=nerdflix / ext4 noatime,commit=30,errors=remount-ro,x-systemd.growfs 0 1\n' > /etc/fstab
echo nerdflix > /etc/hostname
printf '127.0.0.1 localhost\n127.0.1.1 nerdflix\n::1 localhost\n' > /etc/hosts
echo LANG=C.UTF-8 > /etc/default/locale
ln -sf /usr/share/zoneinfo/Etc/UTC /etc/localtime
# Slow or needless at every start on a device like this.
systemctl disable NetworkManager-wait-online.service e2scrub_reap.service >/dev/null 2>&1 || true
# Checks the disk after a power cut; Debian cannot see the file system from inside the image.
printf 'FSTYPE=ext4\nCOMPRESS=zstd\nCOMPRESSLEVEL=10\n' > /etc/initramfs-tools/conf.d/nerdflix-os
# The way back if the first update does not work.
install -D -m 644 /root/nerdflix-os.deb /var/lib/nerdflix-os/current.deb
plymouth-set-default-theme nerdflix
update-initramfs -u
FINISH
mmdebstrap --variant=minbase --keyring="$keys" --components="main contrib non-free non-free-firmware" \
  --aptopt='APT::Install-Recommends "false"' \
  --dpkgopt='path-exclude=/usr/share/man/*' --dpkgopt='path-exclude=/usr/share/doc/*' --dpkgopt='path-include=/usr/share/doc/*/copyright' \
  --dpkgopt='path-exclude=/usr/share/locale/*' --dpkgopt='path-exclude=/usr/share/help/*' \
  --include="$(IFS=,; echo "${extra[*]}"),$(dpkg-deb -f "$package" Depends | tr -d ' ')" \
  --customize-hook="copy-in $work/nerdflix-os.deb $work/finish /root" \
  --customize-hook="chroot \"\$1\" env DEBIAN_FRONTEND=noninteractive dpkg -i /root/nerdflix-os.deb" \
  --customize-hook="chroot \"\$1\" sh /root/finish" \
  --customize-hook="cd $work/boot && APT_CONFIG=\"\$MMDEBSTRAP_APT_CONFIG\" apt-get download -q shim-signed shim-helpers-amd64-signed grub-efi-amd64-signed" \
  --customize-hook="rm -f \"\$1\"/root/nerdflix-os.deb \"\$1\"/root/finish \"\$1\"/etc/apt/apt.conf.d/99mmdebstrap" \
  trixie "$system" \
  "deb $mirror trixie main contrib non-free non-free-firmware" \
  "deb $mirror trixie-updates main contrib non-free non-free-firmware" \
  "deb $security trixie-security main contrib non-free non-free-firmware"
: > "$system/etc/machine-id"; rm -f "$system/var/lib/dbus/machine-id" "$system/etc/resolv.conf"

# ---- start-up files ----
for deb in "$work"/boot/*.deb; do dpkg-deb -x "$deb" "$work/boot"; done
efi=$work/efi/EFI; mkdir -p "$efi/BOOT" "$efi/debian"
cat > "$efi/debian/grub.cfg" <<'CFG'
set timeout=0
search --no-floppy --label nerdflix --set=root
linux /vmlinuz root=LABEL=nerdflix ro rootwait quiet splash loglevel=3 systemd.show_status=false vt.global_cursor_default=0
initrd /initrd.img
boot
CFG
cp "$efi/debian/grub.cfg" "$efi/BOOT/grub.cfg"
# Debian's signed files, so Secure Boot can stay on.
cp "$work/boot/usr/lib/shim/shimx64.efi.signed" "$efi/BOOT/BOOTX64.EFI"
cp "$work/boot/usr/lib/grub/x86_64-efi-signed/grubx64.efi.signed" "$efi/BOOT/grubx64.efi"
cp "$work"/boot/usr/lib/shim/mmx64.efi* "$efi/BOOT/mmx64.efi"
# shellcheck disable=SC2016 # GRUB fills this in
echo 'configfile $cmdpath/grub.cfg' > "$work/ia32.cfg"
# Some older tablets with a 64-bit processor only start 32-bit files. This one is not signed.
grub-mkstandalone -O i386-efi -o "$efi/BOOT/BOOTIA32.EFI" \
  --modules="part_gpt fat ext2 search search_label search_fs_uuid linux normal configfile efi_gop efi_uga" "boot/grub/grub.cfg=$work/ia32.cfg"
# Computers from before UEFI start with the first sector, which loads the rest from a small partition of its own.
grub-mkimage -O i386-pc -p '(,gpt1)/EFI/BOOT' -o "$work/bios.img" biosdisk part_gpt fat ext2 search search_label search_fs_uuid linux normal configfile echo

# ---- the disk ----
start=2048 esp=$((128 * 2048))
root=$((($(du -sm --apparent-size "$system" | cut -f1) * 115 / 100 + 300) * 2048))
mkdir -p "$out"; img=$out/nerdflix-os.img; rm -f "$img"
truncate -s $(((start + esp + root + 2048) * 512)) "$img"
truncate -s $((esp * 512)) "$work/esp.img"
mkfs.vfat -F 32 -n NERDFLIXEFI "$work/esp.img" >/dev/null
mcopy -s -i "$work/esp.img" "$work/efi/EFI" ::
dd if="$work/esp.img" of="$img" bs=1M seek=$((start / 2048)) conv=notrunc,sparse status=none
mke2fs -q -t ext4 -L nerdflix -d "$system" -E offset=$(((start + esp) * 512)) "$img" $((root / 2))k
# No end given for the second partition: it takes the rest, so rounding can never make it smaller than its file system.
sgdisk "$img" -n "1:$start:$((start + esp - 1))" -t 1:ef00 -c 1:EFI -n "2:$((start + esp)):0" -t 2:8304 -c 2:nerdflix >/dev/null
sgdisk "$img" -a 1 -n 3:34:2047 -t 3:ef02 -c 3:BIOS >/dev/null
python3 - "$img" /usr/lib/grub/i386-pc/boot.img "$work/bios.img" <<'BIOS'
# What grub-bios-setup does, without needing a real drive: tells each part where the next one lies.
import struct, sys
first, rest = bytearray(open(sys.argv[2], "rb").read()), bytearray(open(sys.argv[3], "rb").read())
assert len(rest) <= 2014 * 512
struct.pack_into("<Q", first, 0x5C, 34)
first[0x66:0x68] = b"\x90\x90"  # some BIOSes name the wrong drive
struct.pack_into("<Q", rest, 500, 35)
with open(sys.argv[1], "r+b") as image:
    image.write(first[:440])
    image.seek(34 * 512)
    image.write(rest)
BIOS
sgdisk -i 2 "$img" | grep -q "'nerdflix'"
[ -z "${COMPRESS:-}" ] || { rm -f "$img.xz"; xz -T0 -6 "$img"; }
ls -lh "$out"
