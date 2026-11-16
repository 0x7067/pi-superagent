# GitHub mention to pull request

Needs a test repository with `.pi/superagent.yml` and the bot invited with write access (see the README's "Serve a
repository"), and its webhooks reaching the Worker: the forwarder from the skill's local setup, or a repository webhook
for a deployed copy. Locally the repository is `0x7067/pi-superagent-local` and the bot `0x7067-superagent`. Run `gh`
as yourself, not as the bot (`env -u GITHUB_TOKEN gh` in a shell that sourced `.dev.vars`).

```sh
R=<owner>/<test-repo>; BOT=<bot-login>
N=$(gh issue create -R $R --title "greet() misspells Hello" --body "The test fails." | grep -o '[0-9]*$')
gh issue comment $N -R $R --body "@$BOT please fix the typo in src/greet.js so the test passes."
# The reply waits for the draft's checks (90 seconds when the repository has none): about five minutes in all.
until gh api repos/$R/issues/$N/comments --jq '.[].body' | grep -qE '✅|❓|🔎|⏸️'; do sleep 30; done
gh api repos/$R/issues/$N/comments --jq '.[] | "["+.user.login+"] eyes="+(.reactions.eyes|tostring)+" "+(.body|split("\n\n<!--")[0])'
gh pr list -R $R --head superagent/$N --json url,author,isDraft
```

Each delivery's answer is the Worker's response body. On a deployed copy it is under the repository's Settings,
Webhooks, Recent Deliveries. Locally the forwarder prints nothing, and the answers are kept on its `cli` hook; read the
newest five (a delivery id is too large for jq's numbers, so it is read from the raw JSON):

```sh
H=$(gh api repos/$R/hooks --jq '.[]|select(.name=="cli")|.id')
gh api "repos/$R/hooks/$H/deliveries?per_page=5" | grep -oE '"id":[0-9]+' | cut -d: -f2 | while read id; do
  gh api repos/$R/hooks/$H/deliveries/$id --jq '"\(.event)/\(.action) \(.status_code) \(.response.payload)"'; done
```

Pass:

1. The asking comment carries one eyes reaction from the bot, and the delivery answers
   `{"result":"opened: mentioned by allowed user"}`.
2. The bot's only comment reads `_This is by an automated agent, not a human._` and then `✅ PR: <url>`. The pull
   request from `superagent/<issue>` is authored by the bot and is no longer a draft. An unproven change ends in
   `🔎 … stays a draft`, and a worker that committed nothing asks with `❓`.
3. A second mention on the same issue that asks for a concrete change ends in `✅ Updated the PR: <same url>`
   followed by the worker's summary, and adds a commit to that pull request.
4. A comment without the mention gets nothing and answers `{"result":"skipped: no mention"}`.
5. A repeated delivery answers `duplicate: …` and adds no comment. On a deployed copy press Redeliver. Locally GitHub's
   redelivery to the forwarder's hook fails with `401` before it reaches the Worker, so replay the stored delivery,
   signed with the shared secret:

   ```sh
   D=<delivery id>; gh api repos/$R/hooks/$H/deliveries/$D > delivery.json
   jq -c .request.payload delivery.json > body.json
   SIG="sha256=$(openssl dgst -sha256 -hmac "$GITHUB_WEBHOOK_SECRET" -hex < body.json | sed 's/^.* //')"
   curl -s -X POST "$AGENT_URL/api/github/webhook" -H "X-GitHub-Event: $(jq -r .event delivery.json)" \
     -H "X-GitHub-Delivery: $(jq -r .guid delivery.json)" -H "X-Hub-Signature-256: $SIG" --data-binary @body.json
   ```

6. Closing the issue answers `{"result":"closed"}` and leaves its pull request open; closing an issue that has no work
   item answers `ignored: no work item`.
7. With `allowWriters: false`, a write collaborator not on the allow list who mentions the bot gets one reply saying
   why, and a second mention adds none. An author without write access gets nothing (`skipped: author … not in allow
   list`). With `allowWriters: true` the write collaborator's mention opens work instead.
