#!/bin/sh
# Start the desktop: Xvfb :1, openbox, Chromium with its profile under /workspace, voxl on :6901.
set -eu
T0=$(date +%s%N)
export DISPLAY=:1
mkdir -p /workspace/browser-profile
rm -f /workspace/browser-profile/Singleton*   # stale lock from a previous container's hostname
Xvfb :1 -screen 0 1280x800x24 -shmem -nolisten tcp -noreset &
for i in $(seq 1 50); do [ -e /tmp/.X11-unix/X1 ] && break; sleep 0.1; done
openbox &
chromium --no-sandbox --ozone-platform=x11 --user-data-dir=/workspace/browser-profile \
  --no-first-run --no-default-browser-check --disable-gpu --disable-dev-shm-usage \
  --password-store=basic --hide-crash-restore-bubble --start-maximized \
  --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
  --remote-allow-origins='*' ${CHROME_FLAGS:-} about:blank &
CHROME=$!
# Chromium binds CDP to loopback only; expose it on 9223 for the host-side agent.
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &
voxl --addr=0.0.0.0 --port=6901 --audio-enabled=false --encoder-threads=2 --convert-threads=2 --max-kbps=8000 &
VOXL=$!
echo "start.sh: processes launched after $(( ($(date +%s%N)-T0)/1000000 )) ms"
# On stop, close Chromium gracefully so it flushes cookies (SIGTERM alone may lose the last writes).
trap 'kill -TERM $CHROME 2>/dev/null; for i in $(seq 1 50); do kill -0 $CHROME 2>/dev/null || break; sleep 0.1; done; kill $VOXL 2>/dev/null; exit 0' TERM INT
wait $VOXL
