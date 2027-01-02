#!/bin/bash
# Used by the Dockerfile next to this file: turns /system into a bootable disk image without needing root on the host.
set -euo pipefail
umask 022
mkdir -p /out /efi/EFI/BOOT /efi/EFI/debian

# Docker owns these three while it builds, so they can only be written here.
rm -f /system/.dockerenv
echo nerdflix > /system/etc/hostname
printf '127.0.0.1 localhost\n127.0.1.1 nerdflix\n::1 localhost\n' > /system/etc/hosts
rm -f /system/etc/resolv.conf   # NetworkManager writes its own

cat > /efi/EFI/debian/grub.cfg <<'CFG'
set timeout=0
search --no-floppy --label nerdflix --set=root
linux /vmlinuz root=LABEL=nerdflix ro rootwait quiet splash loglevel=3 systemd.show_status=false vt.global_cursor_default=0
initrd /initrd.img
boot
CFG
# 64-bit start-up files are Debian's signed ones, so Secure Boot can stay on.
cp /usr/lib/shim/shimx64.efi.signed /efi/EFI/BOOT/BOOTX64.EFI
cp /usr/lib/grub/x86_64-efi-signed/grubx64.efi.signed /efi/EFI/BOOT/grubx64.efi
cp /usr/lib/shim/mmx64.efi.signed /efi/EFI/BOOT/mmx64.efi 2>/dev/null || cp /usr/lib/shim/mmx64.efi /efi/EFI/BOOT/
# Some older tablets with a 64-bit processor only start 32-bit files. This one is not signed.
grub-mkstandalone -O i386-efi -o /efi/EFI/BOOT/BOOTIA32.EFI \
  --modules="part_gpt ext2 search search_label linux normal" "boot/grub/grub.cfg=/efi/EFI/debian/grub.cfg"

sectors=2048 efi=$((128 * 2048))
root=$((($(du -sm --apparent-size /system | cut -f1) * 115 / 100 + 500) * 2048))
img=/out/nerdflix-os.img
truncate -s $(((sectors + efi + root + 2048) * 512)) "$img"
truncate -s $((efi * 512)) /esp.img
mkfs.vfat -F 32 -n NERDFLIXEFI /esp.img >/dev/null
mcopy -s -i /esp.img /efi/EFI ::
dd if=/esp.img of="$img" bs=1M seek=$((sectors / 2048)) conv=notrunc,sparse status=none
mke2fs -q -t ext4 -L nerdflix -d /system -E offset=$(((sectors + efi) * 512)) "$img" $((root / 2))k
# No end given for the second partition: it takes the rest, so rounding can never make it smaller than its file system.
sgdisk "$img" -n "1:$sectors:$((sectors + efi - 1))" -t 1:ef00 -c 1:EFI -n "2:$((sectors + efi)):0" -t 2:8304 -c 2:nerdflix >/dev/null
sgdisk -i 2 "$img" | grep -q "'nerdflix'"
install -m 600 /system/etc/nerdflix/admin_token /out/admin-code.txt
