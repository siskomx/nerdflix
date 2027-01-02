# Builds Nerdflix OS, a USB image that boots straight into Nerdflix. See nerdflix-os/README.md. From the repository root:
#   docker build --platform linux/amd64 -f nerdflix-os/Dockerfile -o out .
# The image is personal: out/admin-code.txt is also inside it. Do not publish it.
ARG BASE=debian:trixie
FROM $BASE AS system
# Extra options for install.sh, such as "--share" or "--server http://nerdflix.local:8080".
ARG OPTIONS= TIMEZONE=UTC KEYBOARD=us
ENV DEBIAN_FRONTEND=noninteractive
# Wi-Fi, graphics and sound in laptops need firmware from outside Debian main.
RUN sed -i 's/^Components: .*/Components: main contrib non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update -q && apt-get install -qy --no-install-recommends \
      linux-image-amd64 initramfs-tools systemd-sysv systemd-repart systemd-timesyncd systemd-zram-generator udev dbus polkitd \
      plymouth plymouth-label network-manager wpasupplicant wireless-regdb iproute2 sudo nano tzdata ca-certificates unattended-upgrades \
      intel-microcode amd64-microcode alsa-ucm-conf firmware-iwlwifi firmware-realtek firmware-atheros firmware-brcm80211 firmware-mediatek \
      firmware-intel-graphics firmware-amd-graphics firmware-intel-sound firmware-sof-signed firmware-misc-nonfree
COPY nerdflix-os/install.sh /usr/local/share/nerdflix-os/
COPY nerdflix-os/home-button/ /usr/local/share/nerdflix-os/home-button/
# The web files come from this checkout, so what you change here is what the image shows.
COPY web/ /tmp/web/
# shellcheck disable=SC2086
RUN bash /usr/local/share/nerdflix-os/install.sh --web /tmp/web $OPTIONS && rm -rf /tmp/web \
    && printf '#!/bin/sh\nexec bash /usr/local/share/nerdflix-os/install.sh "$@"\n' > /usr/local/sbin/nerdflix-install && chmod 755 /usr/local/sbin/nerdflix-install
COPY nerdflix-os/splash/ /usr/share/plymouth/themes/nerdflix/
COPY web/icon-512.png /usr/share/plymouth/themes/nerdflix/mark.png
RUN set -eu; umask 022; \
    ln -sf "/usr/share/zoneinfo/$TIMEZONE" /etc/localtime; test -e /etc/localtime; \
    echo "XKB_DEFAULT_LAYOUT=$KEYBOARD" > /etc/nerdflix/kiosk-local.env; \
    # "owner" is the maintenance login on Ctrl+Alt+F2. Its password is the admin code.
    [ -s /etc/nerdflix/admin_token ] || (umask 077; head -c 9 /dev/urandom | base64 | tr '+/' 'xy' > /etc/nerdflix/admin_token); \
    useradd --create-home --shell /bin/bash --groups sudo,netdev owner; \
    echo "owner:$(cat /etc/nerdflix/admin_token)" | chpasswd; \
    printf '[zram0]\nzram-size = ram / 2\n' > /etc/systemd/zram-generator.conf; \
    # On first start the system grows to fill the drive it was written to.
    mkdir -p /etc/repart.d; printf '[Partition]\nType=root-x86-64\n' > /etc/repart.d/50-root.conf; \
    printf 'LABEL=nerdflix / ext4 noatime,errors=remount-ro,x-systemd.growfs 0 1\n' > /etc/fstab; \
    printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades; \
    plymouth-set-default-theme nerdflix; \
    update-initramfs -u; \
    apt-get clean; rm -rf /var/lib/apt/lists/* /usr/sbin/policy-rc.d; \
    : > /etc/machine-id; rm -f /var/lib/dbus/machine-id

FROM $BASE AS pack
RUN apt-get update -q && apt-get install -qy --no-install-recommends e2fsprogs dosfstools mtools gdisk shim-signed grub-efi-amd64-signed grub-efi-ia32-bin grub-common
COPY --from=system / /system
COPY nerdflix-os/pack.sh /pack.sh
RUN bash /pack.sh

FROM scratch
COPY --from=pack /out/ /
