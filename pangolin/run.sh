#!/bin/sh
# Runs the Pangolin site connector. Credentials come from SITE_ID/SITE_SECRET in .env, or else from /data/pangolin.env,
# which the app writes when you set Pangolin up from Settings (restarts the connector when that file changes).
f=/data/pangolin.env
if [ -n "$SITE_ID" ] && [ -n "$SITE_SECRET" ]; then exec /entrypoint.sh; fi
while :; do
  until [ -s "$f" ]; do sleep 5; done
  m=$(cat "$f")
  ( . "$f"; export SITE_ID SITE_SECRET PANGOLIN_ENDPOINT; exec /entrypoint.sh ) &
  p=$!
  while kill -0 "$p" 2>/dev/null && [ "$m" = "$(cat "$f" 2>/dev/null)" ]; do sleep 5; done
  kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; sleep 2
done
