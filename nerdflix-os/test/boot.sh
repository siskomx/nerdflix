#!/bin/bash
# Starts a copy of the image in an emulator as a modest laptop (2 GB memory, 2 cores) that the tests can steer.
#   nerdflix-os/test/boot.sh out/nerdflix-os.img WORK_FOLDER     (needs qemu-system-x86 and ovmf)
# The processor is a 2008 one. Newer ones (CPU=max) make drawing programs crash in the emulator itself.
# INSIDE=8G adds an empty drive inside the computer. START says how it starts: uefi, secure (Secure Boot), uefi32 or bios.
# STICK= starts without the stick, from the drive inside. PORT lets several run next to each other.
# Only the copy is changed: a root shell on the serial port (WORK_FOLDER/serial) and the browser's test port on 127.0.0.1:9222.
# shellcheck disable=SC2054 # the commas belong to QEMU
set -euo pipefail
img=$(realpath "$1"); mkdir -p "$2"; cd "$2"
if [ -z "${KEEP:-}" ]; then # KEEP=1 starts the same device again
  cp --sparse=always "$img" vm.img; truncate -s "${DISK:-8G}" vm.img; [ -z "${INSIDE:-}" ] || { rm -f inside.img; truncate -s "$INSIDE" inside.img; }
  rm -f vars-*.fd
fi
offset=$(($(sgdisk -i 2 "$img" | sed -n 's/^First sector: \([0-9]*\).*/\1/p') * 512))

mkdir -p seed; tty=ttyS0
printf '[Service]\nExecStart=\nExecStart=-/sbin/agetty --autologin root --keep-baud 115200 ttyS0 dumb\n' > seed/autologin
printf 'NERDFLIX_BROWSER_FLAGS=--remote-debugging-port=9222 %s\n' "${BROWSER_FLAGS:-}" > seed/kiosk.env
echo 'tcp dport 9333 accept' > seed/port
printf '[Socket]\nListenStream=9333\n[Install]\nWantedBy=sockets.target\n' > seed/socket
printf '[Service]\nExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:9222\n' > seed/service
debugfs -w -f - "vm.img?offset=$offset" >/dev/null 2>&1 <<CMD
mkdir /etc/systemd/system/serial-getty@$tty.service.d
write seed/autologin /etc/systemd/system/serial-getty@$tty.service.d/test.conf
mkdir /etc/systemd/system/getty.target.wants
symlink /etc/systemd/system/getty.target.wants/serial-getty@$tty.service /usr/lib/systemd/system/serial-getty@.service
mkdir /etc/nerdflix
mkdir /etc/nerdflix/firewall.d
write seed/port /etc/nerdflix/firewall.d/test.nft
write seed/kiosk.env /etc/nerdflix/kiosk.env
write seed/socket /etc/systemd/system/test-browser.socket
write seed/service /etc/systemd/system/test-browser.service
mkdir /etc/systemd/system/sockets.target.wants
symlink /etc/systemd/system/sockets.target.wants/test-browser.socket /etc/systemd/system/test-browser.socket
CMD
machine=q35 firmware=()
flash() { [ -f "vars-$START.fd" ] || cp "/usr/share/OVMF/$2" "vars-$START.fd"
  firmware=(-drive "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/$1" -drive "if=pflash,format=raw,file=vars-$START.fd"); }
START=${START:-uefi}
case $START in
  uefi) flash OVMF_CODE_4M.fd OVMF_VARS_4M.fd ;;
  secure) machine=q35,smm=on; flash OVMF_CODE_4M.ms.fd OVMF_VARS_4M.ms.fd; firmware+=(-global driver=cfi.pflash01,property=secure,value=on) ;;
  uefi32) flash OVMF32_CODE_4M.fd OVMF32_VARS_4M.fd ;;
  bios) ;;
esac
drives=()
[ -z "${STICK-1}" ] || drives+=(-drive file=vm.img,format=raw,if=none,id=disk -device usb-storage,drive=disk,removable=on,bootindex=1)
[ ! -f inside.img ] || drives+=(-drive file=inside.img,format=raw,if=none,id=inside -device ide-hd,drive=inside,bootindex=2)
accel=(-accel "tcg,thread=multi" -cpu "${CPU:-Nehalem}"); [ ! -w /dev/kvm ] || accel=(-accel kvm -cpu host)
qemu-system-x86_64 -machine "$machine" "${accel[@]}" -smp "${CPUS:-2}" -m "${MEMORY:-2048}" \
  "${firmware[@]}" -device qemu-xhci,id=usb "${drives[@]}" \
  -device virtio-vga -device virtio-multitouch-pci -device virtio-keyboard-pci \
  -audiodev none,id=mute -device intel-hda -device hda-output,audiodev=mute \
  -nic "user,model=virtio,hostfwd=tcp:127.0.0.1:${PORT:-9222}-:9333" \
  -display none -monitor unix:monitor,server,nowait -qmp unix:qmp,server,nowait -serial unix:serial,server,nowait \
  -pidfile vm.pid -daemonize
echo "started, process $(cat vm.pid)"
