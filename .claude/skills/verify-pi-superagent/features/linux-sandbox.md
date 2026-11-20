# Linux sandbox

Needs the test repository from [github-flow.md](github-flow.md) with `sandbox: linux` in `.pi/superagent.yml`, a Go
package with a failing test, and a failing `node --test` suite (`0x7067/pi-superagent-local` has all three). Locally,
Docker must give containers FUSE (the README's "Run it locally"); without it `computerd` refuses `ignore` and the
container never answers its health check.

```sh
R=<owner>/<test-repo>; BOT=<bot-login>
N=$(gh issue create -R $R --title "Both suites fail" --body "go test ./... and node --test fail." | grep -o '[0-9]*$')
gh issue comment $N -R $R --body "@$BOT fix both bugs. Run go test ./... and node --test and tell me the results of each."
until gh api repos/$R/issues/$N/comments --jq '.[].body' | grep -qE '✅|❓|🔎|⏸️'; do sleep 30; done
gh pr view "$(gh pr list -R $R --head superagent/$N --json number --jq '.[0].number')" -R $R --json body,files,comments
```

Pass:

1. The pull request body reports each suite failing before the fix and passing after it: `go test ./...` as `ok` and
   `node --test` as `pass 1, fail 0`. Nimbus can run neither. The worker then puts its evidence on the pull request
   itself, in a comment from the bot.
2. Wait until the item's container stops: ten idle minutes, then `docker ps` (the local Docker) no longer lists its
   `workerd-…-LinuxSandbox-…` container. Mention the bot again on the same issue with a concrete change. It answers
   `✅ Updated the PR: <same url>` and the pull request gains a commit: the repository survived the stop.
3. An item keeps the sandbox it opened with, so check Nimbus with a new item after setting `sandbox: nimbus` on the
   base branch: it answers through Nimbus (no new container starts). Put `sandbox: linux` back afterwards.

## Verify detached command results

Use the real Linux worker on the fixture's greeting exercise. Ask it to run the failing `node --test`, fix the
greeting, run the test again, and deliver a pull request. In the worker transcript, check that both command results
arrive with their actual exit codes and that neither is reported as lost. Independently run `node --test` against the
pull request's exact head and confirm the link reaches the original request. A lost exit result with a live container
is a failed preflight; do not use that run as a prompt-performance measurement.

## Verify a sandbox image change

From the committed task branch, run `node scripts/pin-sandbox-image.mjs --push` with the production registry account
in `CLOUDFLARE_ACCOUNT_ID` and Docker available. This builds and validates the image using the same size limit as the
deploy job and publishes the tag for that commit's `sandbox/` tree. It does not deploy the Worker. Run the same script
with `--check` and expect `true` before relying on the image in a deploy.
