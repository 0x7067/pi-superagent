# Linux sandbox

Needs the test repository from [github-flow.md](github-flow.md) with `sandbox: linux` in `.pi/superagent.yml`, a Go
package with a failing test, and a failing `node --test` suite (`0x7067/pi-superagent-local` has all three). Locally,
Docker must give containers FUSE (the README's "Run it locally"); without it `computerd` refuses `ignore` and the
container never answers its health check.

```sh
R=<owner>/<test-repo>; BOT=<bot-login>
N=$(gh issue create -R $R --title "Both suites fail" --body "go test ./... and node --test fail." | grep -o '[0-9]*$')
gh issue comment $N -R $R --body "@$BOT fix both bugs. Run go test ./... and node --test and tell me the results of each."
# wait a minute or two
gh pr view "$(gh pr list -R $R --head superagent/$N --json number --jq '.[0].number')" -R $R --json body,files
```

Pass:

1. The pull request body reports `go test ./...` as `ok` and `node --test` as passing. Nimbus can run neither.
2. Wait more than ten minutes (the container stops when idle), then mention the bot again on the same issue. It
   answers `✅ Updated the PR: <same url>` and the pull request gains a commit: the repository survived the stop.
3. A repository without `sandbox: linux` still answers through Nimbus.
