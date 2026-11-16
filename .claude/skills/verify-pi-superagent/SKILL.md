---
name: verify-pi-superagent
description: Verify pi-superagent behavior end to end with the real model and real sandboxes, on a local Worker by default and on a deployed copy only for what needs Cloudflare. Use after changing agent, subagent, sandbox or GitHub-flow code, before claiming a feature works.
---

# Verify pi-superagent

`pnpm test` uses a scripted model and an in-memory sandbox. It proves the logic. End-to-end verification drives the
real model, the Nimbus sandbox, the Linux sandbox container and GitHub, and it runs locally: `pnpm dev` starts the
agent Worker in workerd, the same runtime Cloudflare runs, in seconds instead of a 10 to 15 minute deploy. Each file
in `features/` is one behavior with the command that drives it and what a pass looks like.

## Local (default)

`pnpm dev` runs `wrangler.jsonc`'s `env.verify`: no Cloudflare Access, the test repository
`0x7067/pi-superagent-local` (production keeps `0x7067/pi-superagent-playground` to itself), and the `NIMBUS`
binding set to `remote: true`, so subagent tools run in the deployed `pi-superagent-nimbus` Worker.

1. `.dev.vars` (from `.dev.vars.example`) holds `OPENROUTER_API_KEY`, production's `NIMBUS_JWT_SECRET`, any
   `ADMIN_TOKEN`, the bot's `GITHUB_TOKEN` and any `GITHUB_WEBHOOK_SECRET`. Cloudflare credentials (`wrangler login`
   or `CLOUDFLARE_API_TOKEN`) let the remote Nimbus binding connect.
2. Docker must give containers FUSE (see the README's "Run it locally"). On Linux that is rootless Docker:
   `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock pnpm dev`. The first start builds `sandbox/Dockerfile` (about
   four minutes); later starts take about 15 seconds. Export `AGENT_URL` as the `Local:` address it prints
   (`http://localhost:5173` unless that port is taken).
3. For the GitHub features, forward the test repository's webhooks to the local Worker, as yourself rather than the
   bot (a shell that sourced `.dev.vars` has the bot's `GITHUB_TOKEN`; unset it first):

   ```sh
   gh webhook forward --repo=0x7067/pi-superagent-local --url=$AGENT_URL/api/github/webhook \
     --events=issues,issue_comment,pull_request,pull_request_review,pull_request_review_comment \
     --secret="$GITHUB_WEBHOOK_SECRET"
   ```

   A repository takes one forwarder. `Hook already exists` means a stale one: delete the `cli` hook from
   `gh api repos/0x7067/pi-superagent-local/hooks` and start again.

4. Export `ADMIN_TOKEN` and leave `CF_ACCESS_CLIENT_ID` unset: with it the scripts send the Access service token,
   which the local Worker does not check, instead of the admin token. The scripts authenticate by
   `Authorization: Bearer $ADMIN_TOKEN` or, on a WebSocket, `?token=`.

Close the issues and pull requests a campaign opened in the test repository, and stop the forwarder.

## Deployed copy

Only Cloudflare proves Cloudflare Access ([features/auth.md](features/auth.md)), the deploy itself and the container
platform's own behavior. For those, deploy the copy `pi-superagent-verify` from the same `env.verify`, never
production (`pi-superagent`). It gets its own Durable Objects and container application
(`pi-superagent-linuxsandbox-verify`). Every secret command carries the verify target; leave it off and you hit
production.

1. Keep the copy's secrets in a mode 600 file outside the repo, fresh per copy: `ADMIN_TOKEN=$(openssl rand -hex 24)`
   and `PERSON_TOKEN_SECRET=$(openssl rand -hex 32)`, plus `OPENROUTER_API_KEY` and `NIMBUS_JWT_SECRET` from `.dev.vars`.
   The GitHub features also need the bot's `GITHUB_TOKEN` and a `GITHUB_WEBHOOK_SECRET` the repository webhook shares;
   Slack needs the variables in [features/slack.md](features/slack.md). Never put production's `ADMIN_TOKEN` or
   `PERSON_TOKEN_SECRET` on the copy.
2. Deploy the sandbox Worker once if it is missing: `CLOUDFLARE_ACCOUNT_ID=… NIMBUS_JWT_SECRET=… nimbus/deploy.sh`.
   Copy the `NIMBUS_RUNTIME_CATALOG_SHA256` it prints into `nimbus/wrangler.jsonc` and run `npx wrangler deploy` there.
3. Build and deploy the copy with `pnpm run deploy:verify`. `wrangler` prints `Deployed pi-superagent-verify` and the
   URL. The build fixes the deploy target, so `wrangler deploy --env verify` after a plain build deploys to
   production; no other deploy command is used.
4. Load the secrets on the copy by name: `pnpm exec wrangler secret bulk <secrets-file> --name pi-superagent-verify`.
   Read the `Worker "pi-superagent-verify"` line it prints.
5. Export `AGENT_URL=https://pi-superagent-verify.<account-subdomain>.workers.dev` and `ADMIN_TOKEN` (from the file).
   For the GitHub features, point a repository webhook at the copy instead of running a forwarder.

Before and after a campaign, `pnpm exec wrangler deployments list --name pi-superagent` and
`pnpm exec wrangler containers list` should show production's latest deployment and `pi-superagent-linuxsandbox`
unchanged. When it ends, delete the copy: `pnpm exec wrangler delete pi-superagent-verify`, then
`pnpm exec wrangler containers delete <ID>` for `pi-superagent-linuxsandbox-verify` only.

## Features

- [features/sandbox.md](features/sandbox.md): the Nimbus sandbox runs commands, files and git.
- [features/subagents.md](features/subagents.md): the main agent spawns a background subagent and wakes on its result.
- [features/github-flow.md](features/github-flow.md): an allowed mention on an issue becomes a pull request.
- [features/linux-sandbox.md](features/linux-sandbox.md): a repository with `sandbox: linux` runs Go and `node --test`.
- [features/grant.md](features/grant.md): each work item says who asked for it and what let them in.
- [features/slack.md](features/slack.md): a Slack mention or a triaged channel message becomes a work item.
- [features/auth.md](features/auth.md): the chat API refuses callers without Cloudflare Access or the admin token.
- [features/device-tokens.md](features/device-tokens.md): a signed device token admits a named person to the API and the socket.
- [features/ui.md](features/ui.md): the Exact web app loads, signs in with a device token and follows a session live.

Keep the evidence: the scripts print full transcripts; save the output with the PR.
