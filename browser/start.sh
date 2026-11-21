#!/bin/sh
# The container's main process: an X screen, a window manager, and Voxl streaming the screen on port 6901. Voxl asks for
# no password: only the Durable Object reaches the port (getTcpPort), behind the app's own sign-in. Chrome starts when
# the Durable Object says so (`browser start`), once it has put the saved profile back.
set -eu
# The object's key and address for the profile this container hands over on its own (browser/browser's `push`): kept
# where only root reads them, out of the environment Chrome and everything it runs inherit.
mkdir -p -m 700 /run/browser
umask 077
printf '%s' "${PROFILE_KEY:-}" > /run/browser/key
printf '%s' "${PROFILE_URL:-}" > /run/browser/url
umask 022
unset PROFILE_KEY PROFILE_URL
export DISPLAY=:1
Xvfb :1 -screen 0 1280x800x24 -shmem -nolisten tcp -noreset &
until [ -e /tmp/.X11-unix/X1 ]; do sleep 0.1; done
openbox &
# Chrome's DevTools listen on loopback only. The Durable Object records a person's demonstration over them
# (src/sandbox/browser-record.ts), through this relay on port 9223, which only the object reaches (getTcpPort).
websocat --binary --exit-on-eof tcp-l:0.0.0.0:9223 tcp:127.0.0.1:9222 &
voxl --addr=0.0.0.0 --port=6901 --enable-basic-auth=false --audio-enabled=false \
  --encoder-threads=2 --convert-threads=2 --max-kbps=8000 &
VOXL=$!
# Every five minutes the profile goes to the object, when it changed, Chrome left running: a container that dies
# without a signal loses minutes of sign-ins, not the session's.
( while sleep 300; do browser push || true; done ) &
SAVER=$!
# A stop the object did not ask for (a rollout, the inactivity backstop) saves as the object's own stop does: Chrome
# closed over CDP, then the profile handed over. After the object's own save there is nothing new, and it is skipped.
trap 'kill "$SAVER" 2>/dev/null; browser push --close || true; kill "$VOXL" 2>/dev/null; exit 0' TERM INT
wait "$VOXL"
