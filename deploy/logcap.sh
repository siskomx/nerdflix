#!/bin/bash
# Keeps the Unraid syslog (kernel messages included) across a hard freeze, which the flash mirror does not.
# Each line goes to a file on the cache pool and straight out over UDP to another machine, so the last words before a hang survive.
# Start from /boot/config/go:   bash /boot/config/hmp/logcap.sh &       UDP target: LOGCAP_HOST=<ip> (optional, port 514)
D=/mnt/cache/appdata/hmp-syslog; mkdir -p "$D"
[ "$(stat -c%s "$D/syslog.log" 2>/dev/null || echo 0)" -gt 52428800 ] && mv -f "$D/syslog.log" "$D/syslog.old"
echo "$(date '+%b %d %T') logcap: started, boot $(uptime -s)" >> "$D/syslog.log"
tail -n0 -F /var/log/syslog | while IFS= read -r l; do
  echo "$l" >> "$D/syslog.log"
  [ -n "${LOGCAP_HOST:-}" ] && echo "$l" > "/dev/udp/$LOGCAP_HOST/514" 2>/dev/null
done
