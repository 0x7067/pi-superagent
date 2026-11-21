#!/bin/sh
# The container's main process: an X screen, a window manager, and Voxl streaming the screen on port 6901. Voxl asks for
# no password: only the Durable Object reaches the port (getTcpPort), behind the app's own sign-in. Chrome starts when
# the Durable Object says so (`browser start`), once it has put the saved profile back.
set -eu
export DISPLAY=:1
Xvfb :1 -screen 0 1280x800x24 -shmem -nolisten tcp -noreset &
until [ -e /tmp/.X11-unix/X1 ]; do sleep 0.1; done
openbox &
voxl --addr=0.0.0.0 --port=6901 --enable-basic-auth=false --audio-enabled=false \
  --encoder-threads=2 --convert-threads=2 --max-kbps=8000 &
VOXL=$!
trap 'kill "$VOXL" 2>/dev/null; exit 0' TERM INT
wait "$VOXL"
