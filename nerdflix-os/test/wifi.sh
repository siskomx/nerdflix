#!/bin/bash
# Runs inside the emulated device: two simulated radios, one of them a real WPA2 access point called "Home: 5G".
set -e
DEBIAN_FRONTEND=noninteractive apt-get install -qy hostapd dnsmasq-base iw >/dev/null
modprobe mac80211_hwsim radios=2; sleep 2
phy=$(iw dev wlan1 info | sed -n 's/.*wiphy /phy/p')
ip netns add ap; iw phy "$phy" set netns name ap
ip netns exec ap ip addr add 192.168.77.1/24 dev wlan1
printf 'interface=wlan1\nssid=Home: 5G\nhw_mode=g\nchannel=6\nwpa=2\nwpa_key_mgmt=WPA-PSK\nrsn_pairwise=CCMP\nwpa_passphrase=right-password\n' > /run/ap.conf
ip netns exec ap hostapd -B /run/ap.conf >/dev/null
ip netns exec ap dnsmasq --interface=wlan1 --bind-interfaces --port=0 --dhcp-range=192.168.77.10,192.168.77.50 --pid-file=/run/ap-dns.pid
echo ready
