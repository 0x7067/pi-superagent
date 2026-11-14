---
name: verify-pi-superagent
description: Verify pi-superagent behavior end to end against a deployed copy (agent Worker + Nimbus sandbox Worker). Use after changing agent, subagent, sandbox or GitHub-flow code, before claiming a feature works.
---

# Verify pi-superagent

Local tests (`pnpm test`) use a scripted model and an in-memory sandbox. They prove the logic; only a deployed copy
proves the real model, the Nimbus sandbox and Cloudflare's runtime. Each file in `features/` is one behavior with the
command that drives it and what a pass looks like.

## Setup

Verification runs on its own Worker, `pi-superagent-verify`, never on production (`pi-superagent`). `wrangler.jsonc`
has an `env.verify` block: the copy gets its own Durable Objects and its own container application
(`pi-superagent-linuxsandbox-verify`), no Cloudflare Access in front, and the `NIMBUS` service binding to the existing
`pi-superagent-nimbus` Worker (the copy only calls it). Every secret command below carries the verify target; leave it
off and you hit production.

1. Keep the copy's secrets in a mode 600 file outside the repo, fresh per copy: `ADMIN_TOKEN=$(openssl rand -hex 24)`
   and `PERSON_TOKEN_SECRET=$(openssl rand -hex 32)`, plus `OPENROUTER_API_KEY` and `NIMBUS_JWT_SECRET` from `.dev.vars`.
   Never put production's `ADMIN_TOKEN` or `PERSON_TOKEN_SECRET` on the copy.
2. Deploy the sandbox Worker once if it is missing: `CLOUDFLARE_ACCOUNT_ID=… NIMBUS_JWT_SECRET=… nimbus/deploy.sh`.
   Copy the `NIMBUS_RUNTIME_CATALOG_SHA256` it prints into `nimbus/wrangler.jsonc` and run `npx wrangler deploy` there.
3. Build and deploy the copy with `pnpm run deploy:verify` (the first deploy builds the container image and takes a few
   minutes). `wrangler` prints `Deployed pi-superagent-verify` and the URL. The build fixes the deploy target, so
   `wrangler deploy --env verify` after a plain build deploys to production; no other deploy command is used.
4. Load the secrets on the copy by name: `pnpm exec wrangler secret bulk <secrets-file> --name pi-superagent-verify`.
   Read the `Worker "pi-superagent-verify"` line it prints.
5. Export `AGENT_URL=https://pi-superagent-verify.<account-subdomain>.workers.dev` and `ADMIN_TOKEN` (from the file).
   Without Access the scripts authenticate by `Authorization: Bearer $ADMIN_TOKEN` or, on a WebSocket, `?token=`. A
   device token works the same way (see [features/device-tokens.md](features/device-tokens.md)).

Before and after a campaign, `pnpm exec wrangler deployments list --name pi-superagent` and
`pnpm exec wrangler containers list` should show production's latest deployment and `pi-superagent-linuxsandbox`
unchanged.

The GitHub and Slack features need `GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET` (and the Slack secrets) on the copy and a
webhook pointing at the copy. `env.verify.vars.GITHUB_REPO` is the production playground repository; point the copy
at a test repository of its own (edit that var, rebuild, redeploy) so two Workers never answer one repository.

## Teardown

When a campaign ends, delete the copy: `pnpm exec wrangler delete pi-superagent-verify`, then
`pnpm exec wrangler containers list` and `pnpm exec wrangler containers delete <ID>` for
`pi-superagent-linuxsandbox-verify` only. The chat API has no way to delete sessions; the Worker's deletion removes
them. Production's entries stay.

## Features

- [features/sandbox.md](features/sandbox.md): the Nimbus sandbox runs commands, files and git.
- [features/subagents.md](features/subagents.md): the main agent spawns a background subagent and wakes on its result.
- [features/github-flow.md](features/github-flow.md): an allowed mention on an issue becomes a pull request.
- [features/linux-sandbox.md](features/linux-sandbox.md): a repository with `sandbox: linux` runs Go and `node --test`.
- [features/auth.md](features/auth.md): the chat API refuses callers without Cloudflare Access or the admin token.
- [features/device-tokens.md](features/device-tokens.md): a signed device token admits a named person to the API and the socket.
- [features/ui.md](features/ui.md): the Exact web app loads, signs in with a device token and follows a session live.

Keep the evidence: the scripts print full transcripts; save the output with the PR.
