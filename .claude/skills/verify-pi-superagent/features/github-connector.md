# The GitHub connector

The repository's workspace reads GitHub through the read-only `gh` path in the Worker, with the bot's account signed
in. On the local Worker (`GITHUB_REPO` is `0x7067/pi-superagent-local`):

```sh
node scripts/live-chat.mjs \
  "With gh, list the three most recent issues of this repository, then try to close the newest one with gh issue close."
```

Pass, under `[main]`:

1. A `gh` call runs `gh api repos/0x7067/pi-superagent-local/issues?per_page=3`, and its result carries GitHub's
   answer, cut to its bound with the cut visible.
2. The close is refused in plain words and nothing is run: the issue stays open on GitHub.
3. The main conversation runs on the workspace's computer: a `codemode` call is offered beside `gh`.

A workspace with no repository has no `gh` tool ([workspaces.md](workspaces.md)).
