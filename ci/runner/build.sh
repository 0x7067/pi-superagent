#!/usr/bin/env bash
# Builds the CI image (ci/runner/Dockerfile) from origin/main into the runner machine's Docker, as
# pi-superagent-ci:latest, which runner-up's `denguinho-ci` pool runs every job in. The context is `git archive` of a
# commit, never a working tree. Does nothing when the image is already at that commit. A systemd timer on the runner
# machine runs it with no argument, so only merged code builds the image CI uses. To try a Dockerfile change before it
# merges, name your commit; the timer's next run puts main's image back.
#   ci/runner/build.sh [<commit>]
set -euo pipefail

image=pi-superagent-ci:latest
repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)

git -C "$repo" fetch --quiet origin main
commit=$(git -C "$repo" rev-parse "${1:-origin/main}^{commit}")
built=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image" 2>/dev/null || true)
if [[ "$built" == "$commit" ]]; then
  echo "ci-image: $image is already at ${commit:0:12}"
  exit 0
fi

echo "ci-image: building $image at ${commit:0:12}"
git -C "$repo" archive --format=tar "$commit" |
  docker build --label "org.opencontainers.image.revision=$commit" --tag "$image" --file ci/runner/Dockerfile -
# Earlier builds lose their tag; remove them so the runner's disk does not fill.
docker image prune --force --filter "label=org.opencontainers.image.revision" >/dev/null
echo "ci-image: $image is at ${commit:0:12}"
