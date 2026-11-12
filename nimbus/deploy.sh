#!/usr/bin/env bash
# Deploys the Nimbus sandbox Worker. Usage: CLOUDFLARE_ACCOUNT_ID=... NIMBUS_JWT_SECRET=... ./deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_ACCOUNT_ID:?}" "${NIMBUS_JWT_SECRET:?}"
npm install
npx @nimbus-sh/cli setup cloudflare --name pi-superagent-nimbus
npx wrangler deploy
printf '%s' "$NIMBUS_JWT_SECRET" | npx wrangler secret put JWT_SECRET
