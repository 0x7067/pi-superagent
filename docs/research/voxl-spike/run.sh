#!/bin/sh
# run.sh [chrome flags]: start the spike container on the persistent /workspace and wait for CDP.
D=$(cd "$(dirname "$0")" && pwd)
docker run --rm -d --name voxl-spike -p 127.0.0.1:6901:6901 -p 127.0.0.1:9223:9223 -e VOXL_PASSWORD="${VOXL_PASSWORD:?set VOXL_PASSWORD}" \
  -e CHROME_FLAGS="${1:-}" -v "$D/start.sh:/usr/local/bin/start.sh:ro" -v "$D/workspace:/workspace" --shm-size=1g voxl-spike:arm64 >/dev/null
until curl -sf localhost:9223/json/version >/dev/null; do sleep 0.1; done; sleep 1
