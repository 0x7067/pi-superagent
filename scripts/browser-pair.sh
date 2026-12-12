#!/usr/bin/env bash
# CI only. Split the full suite into twice as many time-balanced shards as jobs.
# The second checkout has independent build output, fixture port and app packages.
set -euo pipefail
index=$1
jobs=$2
total=$((jobs * 2))
second=$(mktemp -d "${RUNNER_TEMP:?}/browser.XXXXXXXX")
trap 'rm -rf "$second"' EXIT
git checkout-index --all --prefix="$second/"
ln -s "$PWD/node_modules" "$second/node_modules"
APP_BUILD=$(git rev-parse --short HEAD)
export APP_BUILD

run_shard() {
  cd "$1" || return 1
  node scripts/exact-build.mjs test --shard "$2/$total" 2>&1 | sed -u "s/^/[worker $2] /"
}

run_shard "$PWD" "$index" &
first=$!
run_shard "$second" "$((index + jobs))" &
other=$!
status=0
wait "$first" || status=$?
wait "$other" || status=$?
exit "$status"
