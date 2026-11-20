# GitHub mention to pull request

Needs a test repository with `.pi/superagent.yml` and the bot invited with write access (see the README's "Serve a
repository"), and its webhooks reaching the Worker: the forwarder from the skill's local setup, or a repository webhook
for a deployed copy. Locally the repository is `0x7067/pi-superagent-local` and the bot `0x7067-superagent`. Run `gh`
as yourself, not as the bot (`env -u GITHUB_TOKEN gh` in a shell that sourced `.dev.vars`).

Before opening an issue, read the fixture's `.pi/superagent.yml` and validate the copy with
`node scripts/config-check.mjs <copied-file>`; a fixture still using `dryRun` or boolean `triage` cannot admit work.
For a run meant to prove delivery with CI, check that the fixture also has a pull request workflow and an available
runner. A run on a fixture without checks exercises the no-CI path, not verified delivery through CI.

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
   `🔎 … stays a draft`, and a question the comment only asked gets the worker's answer, with no prefix.
   For a worker-brief change, also inspect the delivered diff and the worker transcript: the branch solves the
   original request, evidence names what actually ran, and any wait for PR checks happens in the harness, not in a
   worker shell call. Judge the behavior and the delivered artifact, not the wording of the worker prompt.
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
   item answers `ignored: no work item`. Replaying the same signed close body answers `ignored: duplicate close delivery`.
   If the original release failed, replay finishes releasing the original sandbox without closing resumed work.
7. With `allowWriters: false`, a write collaborator not on the allow list who mentions the bot gets one reply saying
   why, and a second mention adds none. An author without write access gets nothing (`skipped: author … not in allow
   list`). With `allowWriters: true` the write collaborator's mention opens work instead.

## The agent on its own: `triage: start` and `merge: auto`

Set both and enabled written admission rules in the test repository's `.pi/superagent.yml` (see [admission](admission.md)), and give it a workflow that runs on pushes to the base branch
and one that runs on pull requests. The webhook also needs the Workflow runs event (the local forwarder:
`--events …,workflow_run`).

Pass:

1. A new unaddressed issue by an allowed author with a settled small internal change matching a written rule
   answers `{"result":"assessing"}`. The main agent records the three quoted facts and every enabled rule's
   assessment, then the host posts one acknowledgement and opens a work item from `superagent/<English-name>-<issue>`.
   Its worker rechecks scope independently and eventually posts the ready result.
2. Once the change is verified and checks pass, the issue receives its ready result. The item then merges its head
   itself, with the agent's account, when the rule and the delivery conditions hold: proven, every check on the head
   passed, and a merge GitHub allows — the size of the change decides nothing, and a large proven change merges itself
   as a small one does. Verify the worker's own `gh pr merge` is refused, that a merge which happens posts no extra
   completion reply, and that one GitHub refuses, or an unproven change, or one whose checks did not run, leaves the item
   waiting for a person with one sentence saying why. Before another push, verify auto-merge is withdrawn. The item
   detail's grant line reads `Opened by <author> on GitHub, started by triage under the team's rule`.
3. An author who may not ask starts no work. `triage: ask` or `record: true` records judgments only, with no
   acknowledgement, worker or sandbox. The main conversation's `work_item_eval` lists the judgments.
4. Make the push workflow fail on the merge commit (for example a step that fails when a file the change adds
   exists). Its delivery answers `{"result":"opened"}`, and a work item `run-<first seven of the commit>` appears,
   whose worker is given the run's address; a failed run on a commit a person merged answers `no work item`, and one
   on another branch `ignored: run on <branch>`.
