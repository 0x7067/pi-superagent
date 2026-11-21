# pi-superagent

pi-superagent is a coding agent that serves one GitHub repository. Mention it on an issue, in Slack or in its
web chat, and a worker takes the task from there: it works in its own sandbox, on its own branch, proves the
change, and opens a draft pull request. The agent confirms a request once, stays quiet while it works, and writes
again only when it needs a decision, cannot finish, or a result is ready.

That last sentence is the whole design. The guiding document is [PHILOSOPHY.md](PHILOSOPHY.md), DeepSeek's
philosophy by way of their [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype):
take as little human attention as possible, and give as much value as possible. Every feature, message and screen
here is judged by the attention it costs. The behavior matches their prompts, with Slack in place of Feishu and a
web app in place of their panel.

Under the hood it is a chat conversation in a Cloudflare Durable Object, built on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), with tools that execute
in [Nimbus](https://nimbus-os.dev/docs/) sandboxes. It started from the
[pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare) sample (MIT), and is modeled on
[pi-superagent](https://github.com/aicodewith-team/pi-superagent), a port of DeepSeek's prototype.

## The life of a task

A task is a **work item**. A person asks for work; the repository's `.pi/superagent.yml` decides whether that
person may. The worker acknowledges with one sentence where the request was written; the agent clones the
repository into a sandbox and runs the worker on the branch `superagent/<issue>`. When the branch first reaches
GitHub the harness opens a draft pull request, and the item waits for that commit's checks before the pull
request is ready for review (see Nothing unproven). The worker ends its answer with a verdict, `VERIFIED` or
`UNVERIFIED`; the item's rule decides the merge and nothing in the worker's answer does — a repository that sets
`merge: auto` merges its own proven, green pull request, and one that leaves the default waits for a person.
Closing the issue or the pull request ends the work item and releases its sandbox.

One issue is one work item: a later mention reaches the same worker, sandbox and branch, and updates the same pull
request. Where requests come from, and the kinds without an issue, are under [Starting work](#starting-work).

## The pieces

- **Main agent.** A chat conversation in a Durable Object. It has no files or shell of its own; it delegates. In
  the served repository's session it follows the work items and can look at the work itself: `work_items` lists
  them, `work_item_changes` shows a pull request with its checks and diff, `repository_file` reads a file at any
  branch, and `work_item_result` gives the worker's own account. It can also hold an item, cancel a queued
  request, stop a turn and move a waiting item to the front (see Holding, stopping and moving an item). It changes
  nothing in the repository; workers do.
  It reads CI and deployment state from GitHub itself, never from a work item's report or a version label, through
  **one generic read-only `gh` path**: `gh` runs one allowed command line with the bot's own account already
  signed in — `gh api` (any GET of GitHub's API, which is every question and the next ones too), `gh run list`,
  `gh run view [--log-failed]`, `gh pr view` and `gh issue view` — and answers with the command, its output cut
  to a bounded size with the cut visible, and GitHub's own words and exit code when it fails. A command that would
  write, authenticate as another account, read another repository or fall outside that list is refused in plain
  words, and nothing is run. Three questions people actually ask are wrapped thinly over the same path, never over
  a method of their own: `ci_runs` (a commit's or branch's workflow runs, and for a failed run the job and step
  that failed with a bounded end of its log, where a queued run is not a failure), `base_checks` (whether the base
  branch's own checks are green, and the failing test its log names) and `deploy_state` (the commit the deployed
  Worker reports placed against the base branch's head, or a commit named, by ancestry — which contains which, and
  how many commits apart — never by comparing two strings, with the workflow runs covering it). Nothing is polled
  and nothing is written, and a refusal or a rate limit is reported as one rather than as no CI.
  Its tools, its extensions and its prompt are the served repository's own files, and the Worker it runs in is that
  repository's deployment, at the commit `deployed_version` reports: asked what it can do, it reads those files
  before calling a capability unavailable.
  It is told once when a request ends (ready for review, needs an answer, failed) and passes that on in one
  sentence. Before it says where work stands or what is waiting, it reads again — `work_items` for the items,
  `work_item_changes` for a pull request's state and checks — and rebuilds any list from that read instead of
  carrying an earlier one forward, so a stale claim is not made at all.
- **Memory.** The main conversation and every chat keep a memory across conversations ([`src/memory.ts`](src/memory.ts),
  [ADR 0001](docs/adr/0001-bots.md)): lasting rules a person gives ("from now on…"), preferences, facts about them, and
  a dated log of the work. The agent saves with `remember` on its own and says nothing about it, removes a note with
  `forget` when asked, and reads the memory in its prompt before every request. A few facts every conversation needs,
  such as a person's name and time zone, are shared across the session. Memory is a document of the conversation, so
  it survives an eviction and goes when the conversation is deleted; it never holds a password, token or card number.
- **The workspace's computer.** The session keeps one Nimbus sandbox of its own, `<session>-computer`
  ([`src/computer.ts`](src/computer.ts), [ADR 0001](docs/adr/0001-bots.md)): every chat a person starts, and the main
  conversation of a session that serves no repository, runs the workers' coding tools there (Code Mode over `read`,
  `write`, `edit` and `bash`, behind the same guard), and they share its files across conversations, restarts and
  days. No task releases it, and a fork of a conversation that runs on it runs on it too. A repository's main
  conversation keeps none: it routes the work to workers and changes nothing itself.
- **Skills.** A skill is a saved way of doing a task ([`src/skills.ts`](src/skills.ts),
  [ADR 0001](docs/adr/0001-bots.md)): a file on the workspace's computer, `skills/<name>/SKILL.md`, that a bot saves
  with `save_skill` when a person asks it to keep how it did something, and that any bot reads and follows when a
  request matches it. The session keeps the library's index, so every bot's prompt lists each skill's name and when to
  use it without reading the computer first; `remove_skill` drops one from the list and leaves its file. A save is one
  commit of its text, its place in the library and a receipt, which holds the library to its 100 skills when bots save
  at once and which a call rerun after an eviction finds and does not repeat. The file is then written from the newest
  save, so a slower or rerun call never puts an older save over a newer one, and a skill's listed description moves on
  only to a save whose file was written: a write that fails leaves it describing what the file still holds.
- **Pages and the Library.** A bot publishes a report or dashboard it built on the workspace's computer with
  `publish_page` (one HTML file, or a directory with `index.html` and the files it links by relative paths), and a
  file it made for the person with `save_result` ([`src/pages.ts`](src/pages.ts)). A publish copies the files into the
  session's own SQLite ([`src/pages-store.ts`](src/pages-store.ts)), so the page outlives the computer and a shared
  link shows what the bot published; publishing again with the item's id replaces it and keeps its link. The Library
  (Library in the workspace menu) lists every item, newest first, with the bot that made it. Opening one goes through
  `/api/pages/<id>` (the person's sign-in), which answers with a grant good for twelve hours on
  `/api/p/<workspace>/<grant>/`; a person who shares an item gets `/api/p/<workspace>/<token>/`, a 256-bit link
  anyone opens until they stop sharing it (a new share is a new link) or remove the item. Every file is served with
  `Content-Security-Policy: sandbox` without `allow-same-origin`, so a page's scripts run in an opaque origin: they
  read no cookie or storage of the app, and the app's authorization refuses their requests (`Origin: null`).
  Nothing is cached, and the link stays out of other sites' `Referer`.
- **Handoffs between bots.** The main conversation and every chat a person keeps are the workspace's bots
  ([`src/handoff.ts`](src/handoff.ts), [ADR 0001](docs/adr/0001-bots.md)). `bots` lists them, and `message_bot` hands
  one a self-contained request: an input to its conversation, queued behind what it is doing, admitted once under the
  sending call's request id, and headed `[from bot <name> · id <n> · hop <h>]`. The receiving bot does the work and
  messages the result back when it was asked for one. A request passes through at most three bots, and one turn hands
  work to at most three, so two bots never keep a request going between themselves; a bot's request carries no
  authority of its own.
- **The workspace's browser.** Beside the Nimbus computer, each session has one Chrome of its own, shared by its bots
  ([`src/browser.ts`](src/browser.ts), [`src/sandbox/browser.ts`](src/sandbox/browser.ts)): a `BrowserComputer` object
  in the sandbox Worker, named `<session>-computer`, starts a `standard-2` container ([`browser/`](browser/)) that runs
  Chrome on an X screen and [Voxl](https://github.com/tembo/voxl) streaming that screen. The bots drive it with the
  `browser_*` tools (open, snapshot, click, type, press, screenshot, restart), which run agent-browser over CDP inside
  the container. `browser_take_over` gives the person a link, `/api/computer/` (or `/api/instances/<id>/computer/`),
  where they watch the live screen and use it to sign in, pass a CAPTCHA or a second factor; the Worker proxies Voxl
  behind the app's own sign-in, and Voxl has no password to leak. The page also restarts the browser and signs it out
  of everything. The container's disk is ephemeral, so every stop closes Chrome over CDP (which writes its cookies)
  and keeps the profile, without caches, in the object's SQLite storage, and every start puts it back: sign-ins last
  across the 10-minute idle stop, restarts and days. A passkey stays on the person's own device and cannot be used
  through the screen. The image links x264 (GPL) and is never published.
- **Subagents.** `subagent_spawn` starts a background conversation with its own Nimbus sandbox (files, shell, git,
  node, python). The main agent keeps chatting; it does not wait or poll.
- **Reports.** A subagent's transcript and tool calls never enter the main agent's context. The main agent sees the
  task it wrote, short milestone reports sent with `report_to_parent` (`progress` at most once a minute per
  subagent, `blocked` with one question, `ready`, `failed`, `dropped`), and the final result, cut to 2,000
  characters. A `blocked` report and the final result wake the main agent. `subagent_result` reads the full
  transcript on demand.
- **Two sandboxes.** Nimbus (WebAssembly on Workers) is the default: cheap, instant, and limited to the runtimes it
  ports. It runs in the sandbox Worker, one `NimbusSession` Durable Object per sandbox, beside the Linux sandbox
  (see Deploy). A repository that sets `sandbox: linux` gets a Linux container per work item instead, through
  [`@cloudflare/computer`](https://github.com/cloudflare/computer): any language and test runner, root and internet
  access, Node, Python, Go, pnpm, bun and uv preinstalled, and `mise` for everything else. The repository's files
  live in the sandbox object's storage and survive the container, which stops after ten idle minutes; dependency
  folders such as `node_modules` stay on the container's disk and are reinstalled after a stop. Clone and push run
  in the Worker.

  A work item's worker gets the bot's token in its environment (`GH_TOKEN` for `gh`, and git asks `gh` for it
  through a credential helper); the guard refuses commands that name the token, and output that repeats it is
  masked. That is a default, not a security boundary: the worker acts as the agent's account. Nimbus has no `gh`.

  The agent's own `gh` reads do not run in a sandbox: [`src/github/gh.ts`](src/github/gh.ts) is a read-only command
  path in the Worker that speaks GitHub's API with the same bot token, so one look costs one request rather than a
  container. A `linux` sandbox is where the real `gh` binary lives, for a command the API cannot answer; it starts
  on demand as a `standard-4` instance and stops after ten idle minutes, and the session's deploy watch looks every
  fifteen minutes, which would keep one warm around the clock for reads the API answers in milliseconds.

- **Guard.** Subagents run without approval prompts, so a denylist blocks dangerous `bash` calls (sudo, `rm -rf /`,
  force pushes, `curl | sh`, credential reads). It is a safety net; the sandbox is the boundary. A work item's
  worker may force-push once, only in the turn that credits a reviewer, and only as
  `git push --force-with-lease=<its branch>:<the remote head it was given> origin <its branch>`.
- **Worker Code Mode.** Work-item workers and background subagents use `codemode` to call `tools.read`,
  `tools.edit`, `tools.write`, and `tools.bash`, and return just the results they need. The script runs in a
  stateless QuickJS object in the sandbox Worker; the session still authorizes and records each tool call, and
  the tools still use the assigned Nimbus or Linux workspace. Reporting, work-item controls and the main
  conversation's tools stay direct. For text files, `tools.read` returns `text` and `diagnostics` separately,
  including any continuation notice. Image results still go straight to `image()`.
- **Durability.** Every step is a pi-durable task with a checkpoint. After an eviction the object reopens its
  SQLite storage and continues; request IDs keep each task and each report delivered once. The detail, and what a
  repeat costs, is under [What survives an eviction](#what-survives-an-eviction).
- **Temporary failures.** Sandbox setup, publishing and verification wait and retry the same authorized request
  on a rate limit, a temporary service failure or a sandbox reset. A phase gets up to three retries, respects the
  service's retry deadline within a 15-minute window, and resumes after a restart. Publishing checks what already
  reached GitHub before writing again. The agent reports an unrecoverable failure instead of asking permission to retry.

## What survives an eviction

The session is one Cloudflare Durable Object whose storage is SQLite, and every model call and tool call is a
pi-durable task with a checkpoint. While work can run the object keeps its alarm armed, so an instance the platform
evicts is started again and resumes from the last checkpoint rather than from the request. This is what the eviction
tests establish: `test/eviction.test.ts` and the "when the host dies" tests in `test/workitems.test.ts` and
`test/subagents.test.ts`, which die at each phase boundary; `test/recovery.test.ts`, which evicts a real Durable
Object and lets the alarm start it again. `docs/durability.md` is the audit behind this section.

- **Work continues where it stopped.** A work item's run resumes in the phase it was in: the clone is marked ready in
  the sandbox, so a resumed run does not clone or prepare again; a turn whose answer is already committed is not asked
  of the model again; a subagent resumes at its report; a scheduled delivery resumes at its instruction; a watch sleeps
  and looks again. A model request the host died during is retried by the object itself, so a provider may be asked
  twice; the answer the run keeps is the one that landed, and a partial answer a cut-off request streamed is kept as an
  aborted entry rather than as a second answer.
- **What repeats is found again.** A step that writes outside the host is asked for again, and each repeat reads first
  what is already there: the branch head (pushing a pushed branch changes nothing), the pull request of the branch (one
  pull request), a comment's marker in the thread (one result, one acknowledgement, one question), the settled
  submission of a request id (one answer to a person's message, one report to the main agent, one delivery, one
  evidence turn per pushed commit), and the merge GitHub already made (one merge). The merge attempt is recorded
  before GitHub is asked, so a host that dies between the decision and the merge reads back which of the two happened.
- **What is not exactly once.** A push, a comment and a merge request may already have landed when the host died, so
  each is asked for again; the read-back above is the dedupe, and GitHub refusing to merge a merged pull request is
  the last one. A `bash` call the eviction cut off is reattached to the command the sandbox is still running, keyed
  by the call, so its output is read instead of the command running twice; a sandbox that cannot reattach means the
  model is told the call was interrupted. A command a worker runs through its own `gh` is outside this: the worker's
  merge is refused by the guard, but the harness does not dedupe what a worker writes by hand.
- **A host that keeps dying is not silence.** After `settings.restartLimit` cut-offs in a row a task ends instead of
  running again: the person's message settles `unanswered` with its reason, the work item holds a failure for a
  person, and the main conversation is told. A scheduled delivery and a Slack reply retry with a growing wait and say
  so when they give up.

What these tests do not prove: GitHub and the sandboxes are fakes here, so the read-back dedupe is proven against a
fake's state, and no test here pushes to a real repository or merges a real pull request.

## How the agent behaves

### Acknowledgement

Before substantial work on a person's message (a mention, a follow-up, a comment or review on the pull request, a
Slack message), the worker calls `work_item_ack` with one sentence naming the change, such as "On it: changing the
settings page's “Save changes” button to “Save”." The harness posts it once per message, where the message was
written: on the issue or pull request, in the line comment's review thread, or in the Slack thread. A post that
fails is retried in the background until it goes through; one still pending when the result is due is posted just
before it. Bots, failing checks and failed runs get none; rule admission supplies its own acknowledgement, and neither does the chat, where the main agent
confirms a request itself. A quick question is answered directly instead: a turn that changes nothing and asks
nothing posts the worker's outcome sentence as the answer, where the person wrote, and the item goes back to where it
stood, a person's hold included, as DeepSeek's report with `reply_to_trigger_id`.

### One question at a time

When a decision only a person can make holds up part of the work, the worker calls `work_item_ask` with one
concrete question and goes on with what is unambiguous and authorized. The harness records the question on the
work item and posts it once where the person of the message the worker is on wrote (the issue, the pull request,
the line comment's review thread or the Slack thread), or, when a bot, a check or a rule raised it, where the
item's request was made, as its grant records. The worker can name an earlier person's message instead, such as
the original request, by the id its follow-up prompt lists (`m1`, `m2`, …); the harness records each person's
message and where it was written, and refuses an id it does not know. A question for work from the chat goes to
the main conversation, which asks it there. Delivery is retried like an acknowledgement's, and comes after the
acknowledgement of the same request. The same question again changes nothing, and a different one replaces it. A
turn that ends with the question open posts nothing else and opens no pull request: the item waits for the answer.
The decision is the person's: meanwhile the worker continues only work that is unambiguous and authorized. The
answer reaches it as a follow-up that names the open question, and it clears the question explicitly with
`work_item_ask` and no question once answered or no longer needed, as DeepSeek's `human_action: null`; a ready result
clears it too. `BLOCKED` stays
for when no work can go on until a person acts.

### Nothing unproven

A pull request opens as a draft. The work item then waits for the checks of its head commit, asleep between looks:
green marks it ready for review and only then tells the person; red sends the failure back to the worker. A
repository with no checks is ready after 90 seconds without one. A person's message or a bot's review comes before
the checks: when it asks for nothing, or only asks something the worker answers, the verification goes on where it
stopped, and otherwise the request it interrupted gets its result with the next result that finds the pull request
ready, just before that one.

A worker chooses how to deliver the requested outcome within scope, follows the repository's required checks, and
uses the smallest local proof that can catch a defect. It runs and records required checks CI does not cover. It
pushes a reviewable result and ends the turn so the harness can open the draft. In the evidence turn it attaches
its proof, with a verdict line `VERIFIED` or `UNVERIFIED: <what is missing>`. The harness waits for the checks of
that commit and brings a failure back to the worker; the worker does not wait for the check in a model turn.
Missing checks prove nothing.

A change that touches behaviour only a device reports — the keyboard's inset, a rotation, a safe-area edge, focus
after the keyboard closes, a connection that goes silent — is proven in two named halves, never as a whole, and the
worker writes both into its pull request. The **logic** is what the app does with that input, proven in the web host
by feeding the input the platform would to the app's own code path, with a contract test: the layout viewport the
keys leave (`resize 390x508` for a 336-point keyboard on a 390x844 phone, iOS ending the page at the keyboard's top), a
rotated size, or the test host's silent socket, a connection that stops delivering without closing. The **platform
integration** is that the device reports it, which no test here can prove: the pull request names it in one line,
what was not proven and the exact steps a person follows on a device to confirm it. The change is ready for review
when the logic is green and that line is written; it is never described as fully proven, and its absence is a review
failure.

Nothing is proven by a run nobody saw: an item becomes ready for review only when the checks of its head commit are
green, and a worker that says `VERIFIED` of a suite it did not run has proven nothing. It reads the repository's
`.pi/AGENTS.md` for how to run and test, or its `AGENTS.md` or README when it has none, and works it out when they do
not say. A change with nothing to run is proven by a written check. A change to what a user sees still needs a passing
interface test and a Before and After pair of real screenshots of the changed screen, Before from the base revision
and After from the change: CI cannot look at a screen, so the worker runs that test and takes that pair itself. In a
Linux sandbox it has Chromium, `agent-browser` to drive it, ffmpeg and `gh` signed in as the agent, and once its pull
request exists it attaches screenshots and video to the description itself, the one place `gh` uploads a file without
posting a comment; what each file shows goes into the summary, which the pull request's state comment carries. An
unproven change stays a draft and waits for a person. That proof, not the files a change touches, is what decides
whether it merges itself, and no sentence of the worker's answer does: a proven, green change to what a person sees
merges exactly as any other does (see [Feedback and merging](#feedback-and-merging)).

### One state comment per work item

A work item with a pull request keeps one comment on it, which always says where the item stands now: what the work is
for, whether it is queued, running, waiting on a person, ready for review or stopped and why, what the last round came
to, and what proves its head. Every change rewrites that comment in place, so a pull request that takes several rounds
reads as its current state rather than a log. Its wording is a statement of the present: it never counts rounds, never
says when it was written, and carries no mark of a rewrite. GitHub's own "edited" badge on a comment is GitHub's, and
nothing can remove it. What a person wrote is still answered where they wrote it — a comment, a review or a line
comment gets its reply in that thread, and a review thread is resolved as before — and the comment's id is kept on the
item, so a redelivery, an eviction or a replayed round rewrites that comment instead of posting another. A deleted
comment is posted again under a new id, and an item that ended leaves its last state as it was.

### Feedback and merging

What a person on the allow list (or, with `allowWriters`, anyone with write access) writes on a work item's pull
request (a comment, a review, a line comment) goes to its worker without a mention, and a fix is answered by the
push alone. Failing checks and automated reviewers get three automatic rounds per work item; after that it waits
for a person, whose next request starts the rounds over. Feedback on the pull request of a work item a person
stopped gets one reply naming the issue to mention.

A person who reviews a work item's pull request (a review or a line comment, whether or not it asks for work) is
credited on it once, as DeepSeek's workers credit reviewers. In the worker's next turn, `git filter-branch
--msg-filter 'git interpret-trailers --if-exists addIfDifferent …'` gives every commit of the branch since its base one
`Co-authored-by: <name> <id+login@users.noreply.github.com>` trailer per person credited so far, changing only commit
messages, and the worker pushes the branch leased against the exact head it was given; a rejected push stops it with
`BLOCKED`. Commits it adds later carry the same trailers. The work item records who was credited and the commits the
rewrite replaced. The rewritten head has the old head's tree, so it keeps that head's proof and readiness: the turn
attaches no new evidence unless the worker commits on top of it. Bots and the agent's own account are never credited; a merged pull request is not rewritten, and its
reviewer is recorded as uncredited.

People merge by default. With `merge: auto` and `sandbox: linux`, the item merges its own ready pull request: a
delivery step that runs after the verified ready result reaches the person reads the rule the file sets now, the proof
the item recorded for its head commit and the checks GitHub reports for that head, and asks GitHub to merge that head
when they allow it. The worker never merges and never approves: `gh pr merge` and `gh pr review` are refused in its
sandbox. The owner approved using the existing agent account; no separate merge token is needed. Production runs
`merge: person` since the owner retired the coding agent ([ADR 0001](docs/adr/0001-bots.md)): a person merges.

Who merges is read when the item is ready to merge, not when it opened: the session reads the file as it opens and
gives every ready pull request the delivery its rule calls for, once, so a rule the team changes on the base branch
reaches the pull requests already waiting for a person. A rule the file cannot give, because it cannot be read, leaves
the rule the item opened under in force, and never turns an item into one that merges itself.

The merge is decided by `mergeDecision` and performed once per head commit: the attempt is written on the item, in
the same transaction that authorises it, before GitHub is asked, so a restarted or re-run delivery never asks twice,
and a merge found afterwards is the item's own. The authorisation re-reads the item as it stands then: a hold a person
set, or a request they wrote, committed while the delivery was reading GitHub, stops the merge. An attempt whose
outcome GitHub never answered — the call was cut off — is left unresolved and asked again, so a merge nobody knows
happened is never rested on in silence.

The approvals the team asked for are part of the conditions. A review that was requested and not given, or a reviewer
who asked for changes, holds the merge as a red check does. A team that wants a person on every change says
`merge: person`.
None of the conditions reads what the change touches: a proven change to what a person sees merges itself exactly as
any other does, and the proof its worker owes for it — its interface test, its Before and After captures — is what
decides, not the files it names. (The owner asked for this; the earlier rule held such a change for a person on the
strength of an approver its instructions name, which no code can read, and it left green, proven app changes unmerged.)
A head merges only when it is proven and every check on it passed. A check GitHub reports as `skipped` or `neutral`
did not run: it never blocks a merge and never counts for one, so a head whose checks were all filtered out waits for a
person, and one green check beside a skipped suite merges. There is no size bound: the owner removed it deliberately, so
a large change merges itself exactly as a small one does, and what protects a large change is its proof, its checks, and
a person's review where the team sets `merge: person`. Anything else — a check that failed, an unproven change, a
merge GitHub refuses — waits for a person, and the item says in one sentence why.

A check that has not finished is not a verdict either, and the item does not give up on it. GitHub's runners can be
queued for longer than the item waits: past the readiness bound the item records what is still open, says it in its
state comment and to the person, and keeps watching that head — the watch proves it in code when the set settles green,
and the delivery merges it then; a red check goes back to the worker as any red check does. Nothing is left as a silent
green pull request: its state comment names what it waits for — `Checks not green yet on <commit>: <checks>`, or
`Not proven yet: <what is missing>` — and a wait for a person says so in the same place. A merge that happens adds no
message: the person already read the result, and GitHub shows the merge.

New input and every push withdraw an auto-merge a person may have enabled, including a reviewer's credit rewrite. A
failed withdrawal stops the push. The ready result is delivered before any merge, so a close webhook cannot lose that
result.

### The pull request stays watched

A work item does not end when its pull request is ready for review: it stays with that pull request until it merges,
closes, or a person drops or stops it, and settles what stands in the way. The watch is the run's own durable phase,
not a conversation: it reads the pull request through the GitHub client in code — its state, mergeability, head and
checks — decides in code, and sleeps between looks with a growing wait, soon after the push that rested the item and
then less often, never past five minutes. No model call, prompt or transcript line is spent on a look, and a look that
finds nothing wrong writes nothing at all: no comment, no description, no notification, and no space in the Activity
tab, as a healthy state takes none. An eviction loses nothing, because the schedule is durable.

On each look it acts on what it finds:

- **A conflict with the base branch** returns the item to its worker through the normal queue. The worker merges the
  base in its sandbox, resolves the conflict, and pushes. The new head runs verification before delivery resumes.
- **A red check** wakes the worker with the failing check and what it says of itself, bounded: never a log.
- **A head whose checks had not settled** and the set that settles green proves it in code, and the delivery merges
  it; while they have not settled the watch looks again, however many times that takes. This is also what brings an
  item back after its own verification gave up on a set that GitHub's runners left queued.
- **A review that asks for changes** reaches the worker as any review does, through the delivery the review came in.
- **A pull request the file lets the agent merge, with no delivery turn ever decided**, is the merge it should have made:
  that turn is asked for once.
- **Green and proven** is otherwise left to the merge rule: `merge: auto` merges it through the delivery turn described
  above, and `merge: person` waits, silently, while the watch keeps looking in case the base moves under it.

Nothing is counted, and nothing is capped: a pull request that needs a fix twenty times is woken twenty times, and one
waiting a week keeps being watched. What stops a loop is the state a wake was spent on. A wake is owed when the pull
request's head and what is wrong with it differ from the finding recorded on the item — those failing checks, or that
conflict; anything else about the pull request is ignored. A look that finds the same finding again wakes nobody, the
worker having already been given it and nothing having changed since, and a look that finds nothing wrong clears the
record so a later failure is a new wake. The record is a field of the work item, so it is as durable as the item: a
restart, an eviction or a replayed round repeats no wake. A changed pull request — a new head, another check failing, a
conflict that appeared — is a new finding, and one turn.

What it costs: a waiting pull request costs no tokens at all — a look is a few GitHub reads and no model call, where the
sleep-and-poll loop it replaces spent a whole turn, with its growing context, at every wake. A pull request that merges
on its first try costs the turn that did the work and, under `merge: auto`, the delivery turn that merges it; the watch
adds none.

The session's own look at its work and this watch divide the ground. The session looks every five minutes at what runs
— a stalled turn, a run that ended without its request, a subagent nothing runs — and never reads GitHub; it counts a
sleeping watch as nothing alive. The watch looks at one pull request and never at runs, and wakes the worker through the
ordinary queue, so the limit on items running at once still decides when that turn starts. An item that rested ready
before this version begins watching as the session opens, so the pull requests already open, including the ones that
conflict now, are settled without a person asking.

### Threads

A work item subscribes to the threads of the messages that started or joined it (its issue, its Slack threads) and
to the thread of every pull request it opens, as DeepSeek's tickets do. It keeps them after it ends, when its issue
or pull request closes or merges. A message there from a person who may ask for work (the allow list, or writers
under `allowWriters`) reaches the item's worker without a mention, and resumes an ended item: the same worker
conversation, branch and pull request, in a new sandbox. The worker decides what the message asks. For thanks or
ordinary discussion it ends its turn with `NOTHING TO DO: <why>`; the harness then posts nothing, and the item goes
back to where it stood, an ended one to ended.

A pull request closed without merging is reopened when the work goes on; a new one opens only when GitHub refuses.
After a merge, the work goes on a new branch from the base (`superagent/7.2`) and becomes a new pull request, and
the answer still goes where the person asked.

Anyone else's message, and a bot's, reaches the worker as context only, labelled so at the top of its next prompt
(an ended item's when it resumes): it carries no authority, starts no work and gets no acknowledgement. Bots and
checks wake no ended item, and an item a person stopped with `work_item_drop` stays stopped and takes nothing.

A thread can also join an item after it started: a Slack thread whose mention names the item's issue, or the
thread of a message the main agent passed to it (see Handing back). The item subscribes to that whole thread, and
the subscription stays until its worker, having read the thread, finds it is not about the work and detaches it
with `work_item_unrelated` and a one-sentence reason (DeepSeek's `orchestrator_thread_unrelated`). Later messages
there no longer reach the item, and the message the worker was on gets no acknowledgement and no reply. An item's
own threads (its issue, its pull requests, the Slack thread of its request) cannot be detached. A message on a
thread several items follow reaches every one of them, as in DeepSeek: each worker decides it, an ended item
resumes for it, and each answers it under its own key. The main agent can drop every item's subscription to a
thread with `work_item_unsubscribe` (DeepSeek's `orchestrator_thread_unsubscribe`); a later mention there, or
starting or passing on work from it, subscribes the item again.

### Handing back

A worker decides every person's message on its item's threads, first, before it acknowledges it. A request beyond
the item, or for other work, it hands back with `work_item_handback` and a one-sentence reason, without acknowledging
it, as DeepSeek's `orchestrator_trigger_handback`; so is a message that reports a problem beyond the item, even one
that asks nothing of its pull request. Its prompt gives an example: while the item fixes a greeting, "separately, the
calculator's sum subtracts; please fix that in its own pull request" is handed back. A message the worker already
acknowledged, and the request that opened the item, stay the item's. The turn then posts nothing, and the item goes
back to where it stood.

The main agent receives the message with its id (`h1`, `h2`, …), the reason, who wrote it and where, and decides
it as DeepSeek's router does. It can start it as new work (`work_item_start` with `handback`), pass it to another
item, open or ended (`work_item_message` with `handback`; an ended item resumes unless a person stopped it), or
ignore it with a reason (`work_item_ignore`). The harness refuses to give it back to any item that handed it back
along the way, and to an item the message already reached on its thread, whose worker decides it itself. Passing
it on subscribes the receiving item to the message's thread; a new item records where the message was written as
where its request was made, so its questions go there. Its worker acknowledges and answers it where the person
wrote. `work_items` lists the handed-back messages still undecided. One left undecided for 120 seconds expires and
can no longer be routed, as DeepSeek's undecided candidates expire after its assessment timeout
(`eval.timeoutSeconds`, 120 by default).

### A failed run after its own merge

When a workflow fails on the base branch at a commit the agent merged (a deploy that rolled back, a check that
only runs there), the run goes to a new work item with the run's address and the pull request it came from, and its
fix is merged the same way. A fix whose own merge fails again is the next round; after three in a row the fourth
opens under "Needs you" and no worker starts.

### Pushing, and giving up

A work item's worker pushes its own branch with `git` and uses `gh`, signed in as the agent's account, as in
dsh-superagent, and fixes a rejected push itself; the harness opens the draft pull request once the branch is on
GitHub. A worker may open or adopt a pull request itself, as DeepSeek's do; it reports the actual number with its
result (`PULL REQUEST: #<number>`), as their report's `pr_number`, and the harness binds that pull request to the item
once GitHub shows it open on a branch of the repository: it becomes the item's pull request, its thread one the item
subscribes to, and its branch the item's, which the harness publishes, verifies and answers on. An unreported one is
found by the branch the worker's checkout stands on, as DeepSeek's host recovers a missing association. The harness
always takes the work from the tip of the item's branch, never from wherever the checkout stands, so commits on
another branch with no pull request never reach the item's pull request or its description: the turn stops with a
message saying so. A worker that cannot go on ends with `BLOCKED: <why>` or `FAILED: <why>`; the agent then posts that one
message and holds: failing checks and bot reviews are recorded but not delivered until a person writes again, and
any person's message lifts that hold. Transient model failures are retried by the harness (three times, growing
backoff) without a word on GitHub.

### Dropped work

When the work ends with nothing for a person to do (not reproduced, not a defect, a decision already tracked
elsewhere, no request), the worker ends with `DROPPED: <why>`, as DeepSeek's workers report `dropped`. The item closes
without a message, to the thread or to the main conversation, and its sandbox is released; the reason stays on the
item. A request whose verification the dropping message interrupted gets no result either. An open pull request stays
as an explicitly incomplete draft: it becomes a draft again, and its description says the work stopped, what remains
(the worker's reason), the checks that ran on its head and the worker's account. A person's later message on its
threads resumes the item, as for any ended item; bots and checks do not. An item triage started ends this way when its
own check of the issue fails.

### A person's hold

When a person asks the agent to wait, as for product design or their confirmation, the worker records it with
`work_item_hold` and the release condition in their words, and its turn posts nothing. The hold is stored on the item
with the person and where they asked, so it outlasts follow-ups, restarts and the item's end, and every later prompt
of the worker names it. Questions and new technical clues do not lift it: only the person who set it does, by a
message the worker reads as lifting it (`work_item_hold` without a condition); the harness refuses anyone else's lift.
While it stands, bot reviews are recorded but not delivered, a failing check waits silently in the item's queue and
reaches the worker once the hold lifts, after the person's message. Delivery waits too: a held item merges nothing.
When the last hold lifts, verification and delivery continue even when nothing new was pushed; a change the lifting
turn finds unproven goes back to a draft. In the chat, the main agent passes a request to wait on to the worker, and `work_items`
shows each hold. The web app's row says who asked to wait ("On hold for ada"), and the work item's detail line adds
what lifts it. This is DeepSeek's explicit human hold, which their orchestrator forwards as a routing fact and their
workers preserve; unlike a worker's give-up hold, another person's message does not lift it.

### Holding, stopping and moving an item

Between passing an item a message and dropping it, the main agent can hold it, and let it go. Each of the four writes
one quiet line into the item's conversation, says in the chat what it changed, is refused in one plain sentence when it
does not apply, changes nothing when it is called twice, and is stored on the item, so it outlasts a restart.

- `work_item_pause` puts the item on hold for a person and their release condition in one sentence: it starts nothing
  new. A queued request waits, automatic feedback is recorded and not delivered, its pull request is not verified
  further, and no delivery runs. `work_item_unpause` lifts it, and the queue goes on. Dropping the item and the
  rest of the close path work while it stands. This is the main agent's own hold: a hold a person asked for is a
  different one, and only that person lifts it.
- `work_item_cancel` drops one request the worker has not picked up, by its place in the queue (1 is the oldest) or by
  the words it carries. The item, its branch and its pull request are untouched, and the queued count falls. A request
  the worker already picked up is refused in one sentence, since stopping the turn or dropping the item is what applies
  then.
- `work_item_stop_turn` stops the turn a worker is running now and leaves the item, its sandbox, its branch and its
  pull request as they are: what it already pushed stays pushed, nothing is rolled back, failed or dropped, and the
  item waits for the next request with a request already queued starting next.
- `work_item_promote` marks a waiting item so the next free worker takes it before the others, and the mark clears
  itself when it starts.

The app shows them where it already shows state: a held item reads as held, its queued count falls as requests are
cancelled, and a stopped turn stops reading as running. `work_items` carries the hold and the queue position.

### Approvals

An outward call asks the person first, as Grok Bot's Auto Review does
([approvals](https://docs.x.ai/grok-bot/approvals-security-and-privacy#review-an-action)): what `gh` writes from a
worker's `bash` (a comment, a pull request, a merge, a close, a deletion, any `gh api` that is not a read), a change to
the rules that lets more run on its own, anything an Ask first rule matches, and every tool a connector adds to the
outward list in [`src/approvals.ts`](src/approvals.ts). A worker's push to its own branch is the work it was asked for
and asks nothing, nor does a message to a worker, a subagent or another bot. Every conversation selects the gate last,
so the call runs with exactly the arguments the person saw.

- **The gate parks the call.** It is pi-durable 1.6.0's: a `beforeTool` hook returns
  `{ sleep: { signals, until } }`, the call's task sleeps holding no invocation and survives an eviction, and the
  person's answer is a signal to that task. The card it shows is kept in the task's memos, so the app reads exactly
  what the gate decided, and it goes with the task. A script's nested call (code mode) cannot wait, so it is refused
  with that reason.
- **The card** sits in the conversation over the composer, and leads Needs you: the operation, its inputs, and Allow
  once, Always allow, which saves an Allow rule for that tool, operation and target in the same commit as the answer,
  or Deny. A message whose tool carries its words is a draft (Send, Discard), and the person may edit the words before
  it goes. A second answer, from another device, finds the first: the call runs once.
- **Background work expires.** A call whose run answers no person's message (a routine, a report, an incoming event)
  expires 30 minutes after it asked, and the model reads that it was not approved in time; a person's own request
  waits for them. A message from background work always waits, even under an Allow rule. A person's new message
  instead of an answer closes the conversation's open cards, and the run goes on to read it.
- **Rules** live in one session document, up to 20 Ask first and 20 Allow automatically rules: the person's words,
  the tool, and optionally the operation, the target and text the arguments contain. The person sets them in chat
  (`approval_rules`, which asks first before it adds an Allow rule, removes one or turns Auto Review off) or with
  Always allow on a card. Ask first wins over Allow automatically. Auto Review is on by default.

### The session supervises its own work

The session's supervision is harness code, not a prompt: one durable supervisor task per session
([`src/supervisor.ts`](src/supervisor.ts)), asleep between the looks it takes and carried across an eviction by the
one alarm the session arms. Its next look is always armed — as the session opens, from its alarm, and whenever the
harness reports nothing armed, such as after a fault — and it stays armed whether or not anything is watched. A
session that finds nothing armed repairs that itself at the next opportunity and, if it cannot, says once in one
sentence that it has stopped watching: a session that watches nothing never looks healthy. It looks every five
minutes, the session's own default rather than a setting: a look reads about 18 pieces of the session's own state
and writes the one commit that sleeps it to the next, and arming the next look reads about 4 more, so an idle session
costs 288 wakes and about 6,300 storage reads a day, with no GitHub request and no model turn. No cap ends it, and only a merge, a close, a drop or a
person's stop ends a watched item's part of it.

Each look, in code:

- finishes a close a person asked for that an earlier instance did not, gives a work item whose run ended without
  finishing it the run the work item gives it anyway, asks a worker that has shown nothing new for twenty minutes
  where it stands, and reports a subagent nothing runs any more. One nudge stands at a time, and it carries the
  change it expects and by when: the look that follows decides in code whether the work changed, so no model turn
  reads a nudge. A nudge that changed nothing inside its window is not repeated — the item keeps it, marked spent, so
  this piece of work is never nudged again — and one person hears it once, in one line, with what was asked, what came
  back and how many of the session's nudges were followed by a change. A nudge the work moved past while it still
  waited in the worker's conversation is withdrawn instead of answered later. An item on hold is left alone, and so is
  a worker that already has requests waiting: another question would only join that backlog;
- reads each open or draft pull request of the watched items, what production's build is, and — for a merge it has
  left to confirm — how that build stands to the merge;
- hands a branch that conflicts with its base back to its worker as its next step, once per head; when a person's hold
  or a stop keeps the worker from updating it, a person hears why instead, once;
- hands a check that stayed red on a resting item back to its worker, once per head, with the checks that failed;
- gives a ready, proven, green pull request under `merge: auto` the delivery turn the delivery policy names, once per
  head. It arms no auto-merge itself: the policy's own turn reads the head, the proof, the checks and the review
  state, and the item asks GitHub for the merge itself, once per head commit;
- closes an item whose pull request merged while it rested, the repository's own way, releasing its sandbox;
- says once, to the main conversation, when a merge has not become the deployed build 15 minutes after it was seen,
  and once per build and deployed version. It asks GitHub how the build serving now stands to the merge first, and speaks
  only where that build is older than the merge — the one state a deploy that did not land, or one that was rolled back,
  leaves behind. A build on top of the merge is the deploy that landed, since the merge after this one replaces it
  minutes later; a commit GitHub cannot read, and one on a line that contains neither, say nothing. A merge the build
  serving now contains takes an earlier report of it back in one line;
- corrects an ended item whose own record still reports a failure, a wait or a hold it no longer has, clearing the
  flags and the summary with it;
- cancels a recurring scheduled instruction that asks a turn to read `work_items` and the pull requests those items
  opened, which is the work this task does in code, and the later of two instructions that would do the same thing:
  the same words, in the same conversation, on the same cadence in the same timezone, or due at the same instant when
  one-off reminders. Two reminders with the same words at different hours are two jobs, and both wait. A chain's own
  next occurrence is a job of its own, so the routine it belongs to keeps running. A cancellation the session makes
  itself says once, in one sentence, which instruction stopped and why; one a person asked for is answered where they
  asked;
- says once, to the main conversation, when a recurring instruction's chain cannot continue — its delivery failed or a
  deploy no longer carries its kind of task and nothing is armed for it — naming the instruction and why. A chain that
  carried on through a failed run says nothing.

Everything it decides comes from state the session already stores and the pull requests it reads, and everything it
did is recorded in session storage: a look that finds the same condition again, and an instance restarted in the
middle, act nothing twice and wake nobody twice. It writes one quiet machine line when it acted, and nothing at all
when nothing was wrong. `schedule` refuses a new recurring instruction of that supervisory kind in one sentence.

The item and the supervisor divide the work and check nothing twice: a work item's own run watches the pull request it
opened while it works — its checks, its verification and its delivery turn — and the supervisor looks one level up, at
what no run owns: items that came to rest, merges that never deployed, branches that now conflict, stale records and
the session's own instructions. It never re-runs a verification and never waits for a check a run is already waiting
for.

This is a default, not a setting: a team that wants none removes the `ensure` call from
[`src/session.ts`](src/session.ts), which nothing else depends on, and the cadence is `SUPERVISOR_INTERVAL_MS` in
[`src/supervisor.ts`](src/supervisor.ts).

## Starting work

- **On GitHub.** A signed `issue_comment` webhook reaches the session of the served repository, and the repo's own
  `.pi/superagent.yml` (allow list, label rules) decides whether the comment opens work. The worker replies with
  the pull request's link, or with its answer when the comment only asked something. A teammate with write access
  who mentions the agent without being on the allow list is told once why nothing happened, unless the file
  lets writers ask; anyone else gets nothing.
- **From written rules.** `triage: ask` judges written-rule candidates and offers them to a person first; the main
  conversation records judgments about unaddressed GitHub issues, comments and Slack discussion. With
  `triage: start`, an accepted candidate starts work when its author may ask for it, as this repository's own rule
  does, so an issue from someone who may ask is a request; `record: true` always observes, and no enabled written
  rules means no proactive work.
  The main agent reads the thread, assesses every enabled rule once and quotes three independent facts: this project,
  intent to implement a concrete change, and a settled target. Active acceptance posts one specific acknowledgement
  at the source and opens one work item with an English branch name. Observe, ignore and unavailable judgments post
  nothing and create no worker or sandbox. The worker independently rechecks direction and small internal scope.
  Unsettled design feedback and conflicting rules are ignored; failed evidence reads are recorded as unavailable.
  `work_item_eval` lists judgments and loads source context; `work_item_eval_read` expands a message, supplied image
  or bounded repository file; `work_item_eval_decide` records the main agent's judgment. Existing proposals remain
  available for people to start.
- **From Slack.** Mentioning the bot starts a work item, or continues the one that owns the thread; a mention that
  names an issue (`@bot take #12`) works that issue. Setup and the mapping of Slack users are under
  [Slack](#slack).
- **From the chat.** Anyone who can open the chat, which is the repository's session, can ask the main agent for
  work. `work_item_start` works on an existing issue, or on a request of the person's own, which becomes a branch
  and a pull request without an issue. Such an item carries a short handle taken from its title (`new-chat-button`),
  which is what a person and the agent call it, while its key (`c1`, `c2`, …) stays what its address and its
  records use; either one, or the words of its title, names it to the tools. `work_item_message` passes an instruction
  or an answer to a worker. A follow-up from the main chat or the item's own chat resumes a closed item in the same
  conversation. If its pull request merged, new changes start on a fresh branch. `work_item_drop` stops an item and
  closes its pull request with the reason; an item a person stopped does not resume.
  Requests made in the chat are answered in the chat: nothing is written on an issue. The agent asks a person's
  GitHub login once, to name them on the pull request.

The work item's transcript shows the request as soon as the worker takes it. Setup, publishing and other harness
failures appear there too, even if the worker never reached the model.

### Closing or deleting a chat

Ask the main chat to close a specific chat, for example “Close chat 123.” Closing a work chat stops its worker and
preserves the transcript, issue, and pull request. To stop work **and** close its pull request, ask for both explicitly.
A merged pull request stays merged, regardless of who merged it; the linked work item closes without assigning
ownership of that merge to the agent.

“Delete chat 123” permanently removes that inactive transcript from the session's live storage when the session
can restart without interrupting work. Explicitly close a chat before deleting it, even if its work has ended. The main chat and conversations with dependent
forks or owned conversations are protected. Deleting a work chat keeps the closed work item's record and PR; it
does not remove copies of messages already sent elsewhere.

### A second try

A person who wants the work done differently at a point in an item's conversation forks that message: there is one
kind of fork, and it starts a work item of its own with its own conversation, sandbox, branch and draft pull request,
keeping the history up to the message. A fork of an issue's item is a chat-style item (`c…`) named "A second try at
#7", so one item per issue still holds; its grant records who forked and from which item and message, and the item
says "From #7".

A fork carries the work in progress onto its new branch, so it does not start the same work again from the base: the
branch begins at the item's pushed commit when it has one, and whatever that item's sandbox holds beyond GitHub —
edited files, untracked files, commits it has not pushed — is read there through an index of its own and committed on
the fork's branch as its first commit. The item it came from is only read, never written: its sandbox, its branch and
its pull request keep exactly what they had, and nothing of the fork is ever pushed to its branch. The fork's pull
request still targets the repository's base branch, and says in one line that it builds on that item's work, so a diff
that includes it is no surprise.

What a fork can carry has limits, and it falls back rather than refusing. An item that has never pushed anything has
no commit of its own to start from, so the fork starts at the base branch with the history and the uncommitted work.
A released sandbox has no working tree left to read, so the fork starts at that item's pushed commit alone. When the
working tree cannot be read or the patch does not apply, the fork starts cleanly from the base branch and its worker is
told in one sentence that the work in progress could not be carried.

Either way it is asked for the same: a person taps the quiet `⋯` on a message, which reveals its exact time and one
`Fork from here` action; or they say in the main conversation that the work should go another way, and the main agent
forks with `conversation_fork`. The app's one action continues the work somewhere else: a work item of its own from a
work item's message, and a conversation of its own from the main chat, each carrying the history up to that message
and the work the conversation had done, so a direction can be tried without disturbing the chat it came from. It
reads as carrying the work on, never as starting it over, and its branch begins at the parent's work rather than at
the base branch. That conversation is listed under `Forks` in the sidebar and named by its first request, so a person
can open it again after leaving it.

Either way the fork opens a field for what to do differently, in the place the composer sits, with `Cancel` beside
the primary action; the primary action stays disabled until the direction has words, so a fork with no direction
starts nothing. An item forked from another says where it came from ("From #7"). A message a fork cannot take — a tool result
shown alone, a tool call with no words of its own, a line the host wrote — reveals its time and offers no fork, and a
fork the server refuses says why in the app's own error line. A fork taken from the app is the same fork the tool
makes: the direction the app sends is the fork's first request, and a work item's worker or the conversation's own
agent takes it from there.

Any conversation of the session can be forked, not only a work item's, and at any of its entries: `conversation_fork`
takes the chat ID `work_items` shows as `/chat/…` and an entry ID `conversation_entries` lists, and `before=true`
cuts _before_ that entry. A fork of a plain conversation is a conversation of its own, with the history up to the entry.

Two tools make a conversation carrying a message the model refuses recoverable. `conversation_entries` reads any
conversation's window of entries — each entry's ID, who or what wrote it, when, a short excerpt, the tools it called,
and, for an image, the media type it declares, its size and the media type its bytes actually are. A provider that
answers `unsupported image` is then diagnosed from the entry itself. `conversation_fork` with `before=true` on that
entry cuts it out, and the work goes on from a fork that carries the history up to it, instead of being abandoned.

## Run it locally

You need Node.js 24 or newer (portless needs it), pnpm 11 and Bun 1.4.

```sh
pnpm install
cp .dev.vars.example .dev.vars                                     # fill in the secrets, once, in the main checkout
pnpm dev                                                           # prints the Worker's address
AGENT_URL=$(pnpm exec portless get pi-superagent) pnpm app:build   # the web app, built for that address
```

A worktree that treehouse or Claude Code creates copies `.dev.vars` from the main checkout (`.worktreeinclude`), so
the main checkout's copy is the one to keep current. The manifest selects only the root file; build output stays in
its own checkout. When adopting seeding in a pool that already has manually copied `.dev.vars` files, preserve those
files outside idle slots before acquiring them: Treehouse refuses to overwrite files outside its seed inventory.

`pnpm dev` runs through [portless](https://portless.sh), so the Worker keeps one address across restarts:
`http://pi-superagent.localhost:1355`, or `http://<branch>.pi-superagent.localhost:1355` in a linked git worktree,
so each worktree has its own. The first run starts portless's proxy on port 1355, with no sudo; `PORTLESS_PORT`
and `PORTLESS_HTTPS` choose another (`PORTLESS_PORT=443 PORTLESS_HTTPS=1` serves `https://…localhost` and asks for
sudo once). Browsers and curl resolve `*.localhost` names; Node on Linux does not, so before running the scripts
against that address, run `pnpm exec portless hosts sync` once (it writes `/etc/hosts`, with sudo), or give them
the `Local:` address Vite prints. `PORTLESS=0 pnpm dev --port <n>` runs the Worker directly on a port of your
choosing.

`pnpm dev` runs the agent Worker in workerd with the `verify` environment of `wrangler.jsonc`: no Cloudflare
Access and the test repository `0x7067/pi-superagent-local`. Beside it, on a port of its own, it runs the sandbox
Worker (`wrangler.sandboxes.jsonc`, `pi-superagent-sandboxes-verify`), which the agent reaches through Miniflare's dev
registry. Nimbus reads the account's shared R2 caches remotely, for the runtimes it installs, which needs Cloudflare credentials (`wrangler
login` or `CLOUDFLARE_API_TOKEN`).

### The Linux sandbox locally

The Linux sandbox runs `sandbox/Dockerfile` in local Docker, and its container needs FUSE. Miniflare grants it
when Docker runs in a VM (Docker Desktop, Colima, WSL) or, on Linux, when Docker is rootless and `/dev/fuse`
exists ([Cloudflare's local development
guide](https://developers.cloudflare.com/containers/guides/local-dev/#fuse-support)). Rootful Docker on Linux gets
none. Install rootless Docker with `dockerd-rootless-setuptool.sh install` and start the Worker against it with
`DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock pnpm dev`. Two settings of the rootless daemon matter when it
runs next to a rootful one:

- workerd listens for its container sidecar on the Docker bridge's gateway address and falls back to loopback when
  that address is not on the host. Give the rootless bridge a subnet no host interface uses and route host-gateway
  to the host's loopback: `{"bip": "192.168.215.1/24", "host-gateway-ips": ["10.0.2.2"]}` in
  `~/.config/docker/daemon.json` and `DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=false` on the service.
- Tailscale 1.98 and newer sets `net.ipv4.conf.all.src_valid_mark=1` on the host, every new container inherits it,
  and the sidecar's traffic is dropped ([tailscale#19796](https://github.com/tailscale/tailscale/issues/19796)).
  The sidecar starts and the sandbox never does. To clear it for rootless containers only, set
  `net.core.devconf_inherit_init_net=3` (new namespaces inherit from their creator) in `/etc/sysctl.d`, run the
  daemon inside rootlesskit's namespace (`DOCKERD_ROOTLESS_ROOTLESSKIT_DETACH_NETNS=false`), and after it starts
  set `src_valid_mark=0` there:
  `nsenter -U --preserve-credentials -n -t "$(cat $XDG_RUNTIME_DIR/dockerd-rootless/child_pid)" sysctl -w net.ipv4.conf.all.src_valid_mark=0`.

### The web app

The interface is one [Exact](https://github.com/expo/exact) app in `app/`: `app.contract` holds the screens and
`app.ts` the data logic, which reuses the session reducer in `src/client/`. The first `pnpm app:*` command fetches
Exact at the commit in `sandbox/EXACT_COMMIT` into `.exact/checkouts/` and sets up its toolchain (Rust and Chromium), which
takes several minutes once. The sandbox and CI images offer a preinstalled checkout through `EXACT_CACHE`.
It is used only when it matches the pin. A stale cache falls back to a worktree- and pin-specific checkout under
`~/.cache/pi-superagent/exact/`. An explicit `EXACT` must match, except for the old SDK exported at `/opt/exact`
by the Linux sandbox image during the transition.

- `pnpm app:test` runs the app's web tests in headless Chromium. Exact starts a fresh `app/server/fixture.ts`
  process per case. `pnpm app:shot` lets Exact start that same server with the requested scenario. Both use a
  stable checkout-local port so separate worktrees can run at the same time.
- `AGENT_URL=<origin> pnpm app:build` writes the web build to `app/dist`, which the Worker serves. An Exact app
  calls absolute addresses only, so each deployment has its own build; `pnpm run deploy` sets the address itself.
- `AGENT_URL=<origin> pnpm app:dev` runs the web app and rebuilds it on save.
- `AGENT_URL=<origin> pnpm app:agent "<operation>"` drives the built app as a coding agent does (`tree`, `tap`,
  `state`). It connects to that Worker and never starts the fixture, even if no Worker answers.
- `pnpm app:exact <verb>` runs Exact directly through the checked pin and refreshes the app's local checkout link.
- The same app builds for macOS and iOS with `AGENT_URL=<origin> pnpm app:exact mac` or `ios` on a Mac with Xcode
  27.1 or newer. A
  native build has no Cloudflare Access cookie, so it asks for a device token on first launch. Its calls reach the
  Worker through the Access bypass on `/api/sessions` and `/api/identity` (see Deploy), where the Worker itself
  checks the device token.

## Deploy

The agent is two Workers. `pi-superagent` (`wrangler.jsonc`) runs the sessions and serves the web app;
`pi-superagent-sandboxes` (`wrangler.sandboxes.jsonc`, `src/sandboxes.ts`) runs the sandboxes its workers use, the
Nimbus sandbox (`NimbusSession`) and the Linux sandbox (`LinuxSandbox`), which the agent binds by `script_name`. They
change at different rates and need opposite things from a deploy. A session's work waits durably and outlives a
reset, so the agent takes new code at once (`code_update_strategy: immediate`): a fix reaches a busy session without
waiting for it to go idle. A sandbox's build or push would not outlive a reset, so the sandbox Worker leaves a working
object on its old code until it goes idle, for up to an hour, and deploys only when what it ships changed.

Both need the Workers Paid plan (Nimbus uses Worker Loader and facets; the Linux sandbox uses Containers). Deploying
the sandbox Worker builds `sandbox/Dockerfile` and `browser/Dockerfile`, so Docker must be running. The container backend of
`@cloudflare/computer` is experimental; its package version and the `computerd` image tag in the Dockerfile must
match. The sandbox Worker deploys first: the agent binds its classes.

```sh
pnpm sandboxes:deploy && pnpm exec wrangler secret put GITHUB_TOKEN -c wrangler.sandboxes.jsonc   # the sandboxes
pnpm run deploy && pnpm exec wrangler secret bulk .dev.vars                                      # the agent and its web app
```

`pnpm sandboxes:deploy` (`scripts/deploy-sandboxes.mjs`) builds the sandbox Worker and tags it with a digest of what
the build reads, as it is on disk: `src/sandboxes.ts`, `src/sandbox/`, its Wrangler and Vite configuration, the
lockfile, `sandbox/` and `browser/` (with `--pin`, the committed directories, whose images the registry holds). When the live
version carries that tag it deploys nothing, so running it on every deploy of the agent leaves the sandboxes alone unless they changed.

Every push to `main` deploys through `.github/workflows/deploy.yml` once CI passes, with the repository secret
`CLOUDFLARE_API_TOKEN`: the sandbox Worker when it changed, then the agent Worker with the web app CI built for that
commit. It builds an image only when its directory (`sandbox/`, `browser/`) changed: `scripts/pin-sandbox-image.mjs`
tags each image with its directory's git tree hash and points the sandbox Worker's deploy at the pushed images by
digest. Only that build needs Docker, so it runs on a virtual
machine (`denguinho-vm`) and only then; the deploy itself runs in the CI image. Secrets still go up by hand.

A deploy proves itself before it stays. The workflow tags the version with its commit, then asks the new version
for the session list, which names the tag it runs (`version`), and opens the repository's session. When either
fails, it rolls back to the version that was live before and the job fails, so the agent stays reachable. The
check uses the repository secret `ADMIN_TOKEN`, the same value as the Worker's. The session takes the new code at
once, and a deploy of the agent never resets a sandbox. A work item whose sandbox is reset anyway, past the sandbox
Worker's hour, starts its step over by itself. A rollback of the agent takes effect at once. Cloudflare refuses a
rollback across a Durable Object class change, and a rollback leaves the sandbox Worker and its image as they were.

`pnpm deploy:watch [commit]` (default `origin/main`) follows a commit there: it waits for the commit's CI run and
the deploy that run triggers, printing a line when either changes state, then reads which versions Cloudflare
serves and exits 0 only when one is tagged with the commit. It needs `gh` and a Wrangler login. `pnpm logs` tails
the production Worker's log.

Nimbus caches npm packages and its runtimes in three R2 buckets that every instance in the account shares:
`nimbus-npm-cache`, `nimbus-npm-packument-cache` and `nimbus-runtime-cache-public`. A new account creates them
once (`wrangler r2 bucket create <name>`) and publishes the runtimes with
`CLOUDFLARE_ACCOUNT_ID=<id> pnpm nimbus:runtimes`, which prints the catalog's digest: set it as
`NIMBUS_RUNTIME_CATALOG_SHA256` in `wrangler.sandboxes.jsonc`. Do the same when a Nimbus release ships new runtimes;
Dependabot proposes each release as a weekly pull request. Another instance, for another repository, is the same two
deploys under their own Worker names and `GITHUB_REPO`, the agent's `script_name` naming its own sandbox Worker.

### Cloudflare Access

Put Cloudflare Access in front of the agent Worker:

1. A self-hosted application for the Worker's hostname, with an allow policy for the people who may chat and, for
   scripts, a service-auth policy for a service token.
2. A second self-hosted application for `<hostname>/api/github/webhook` with a bypass policy for everyone: GitHub
   cannot sign in, and the Worker verifies its signature.
3. Two more self-hosted applications, for `<hostname>/api/slack/events` and for the chat API paths
   `<hostname>/api/sessions` and `<hostname>/api/identity`, each with a bypass policy for everyone. Slack cannot
   sign in and the Worker verifies its signature. On the chat API paths the Worker is the gate: it accepts a
   device token, the admin token, or the sign-in cookie Access gave the browser, and refuses everything else with 401. Creating a device token (`/api/tokens`) and the app's pages stay behind the first application.
   Add `<hostname>/api/hooks` to the bypassed paths too: an event trigger's sender presents the trigger's bearer key,
   which the Worker checks (see [Event triggers](#event-triggers)). Managing triggers (`/api/triggers`) stays behind
   the first application.
4. One more for `<hostname>/api/p`, with a bypass policy for everyone: a bot's page opens there by its link alone, a
   share token or a short-lived grant the signed-in `/api/pages/<id>` hands out, which the Worker checks. A page's
   own files load from a sandboxed page that carries no cookie, so Access must not stand in front of them.
5. Deploy with `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the first application's
   audience tag), for example `wrangler deploy --var ACCESS_TEAM_DOMAIN:… --var ACCESS_AUD:…`.

### Shared Ravn deployment

Set `SHARED_INSTANCES=true` on a Worker that has its own Cloudflare Access application and points at the shared
sandbox Worker. Configure Access to admit people with a verified `@ravn.co` email. Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` to that application. The Worker also checks the verified email
and uses the Access subject as the owner of every instance. Allow GitHub to reach
`/api/github/webhook` without signing in. The App sends the instance ID in its webhook URL. The Worker checks the
App's signature and installation
and repository IDs. The setup pages, GitHub browser callbacks, and the instance's chat and HTTP API require Access.

Open [production](https://pi-superagent.pedroguimaraes.workers.dev/), sign in with your Ravn email, and choose
**Create instance**. Create and install a private GitHub App, and select one
repository you administer. Choose a provider and sign in with one of Pi's built-in methods, select a model, and
review the repository policy. **Finish setup** verifies that the model responds and adds the policy if the
repository does not have one. Where the default branch requires a pull request, the setup page links to the
PR. Chat opens immediately, and repository work follows the policy once it reaches the default branch.

Each instance owns its GitHub App, installation credentials, provider credentials, chat, and sandboxes. GitHub
installation tokens are restricted to the selected repository and renewed as needed. The runtime credentials
are supplied through setup, so a shared deployment does not need repository or inference secrets in Wrangler.
The existing production repository is the first entry in **Your instances**, available to every signed-in
Ravn teammate. Its chat, API, and webhooks keep their addresses. A personal instance cannot connect that
repository again.

The repository keeps [Ravn staging](https://pi-superagent-verify.pedroguimaraes.workers.dev/) deployed for testing
shared instances. `pnpm run deploy:verify` preserves its shared mode and reads the current staging Access audience
using the `ravn` profile in the Cloudflare CLI. Staging deployment and test cleanup leave production alone.

## Serve a repository

1. Invite the bot account to the repository with write access.
2. Add `.pi/superagent.yml` to the base branch:

   ```yaml
   repo: your-org/your-repo
   mention: "@your-agent-bot"
   # Who may ask for work: the GitHub logins listed, and anyone with write access when `allowWriters` is true.
   allow: [your-github-login]
   allowWriters: false # true: anyone with write access may ask for work too
   baseBranch: main
   maxConcurrent: 1 # work items running at once; raising it starts the waiting ones without a restart
   # What the mute does: when true, record what the agent would do and act on nothing.
   record: true
   sandbox: nimbus # or linux: any runtime and test runner, in a container
   # What a new issue does: ask offers it to a person first, start starts it, and off ignores it.
   triage: off
   merge: person # auto: the item merges its own ready pull request under the delivery conditions
   # The most the session's own work may spend on models in one UTC day, in US dollars; absent is no ceiling.
   maxDailySpend: 25
   rules:
     - id: internal-copy
       instruction: Fix settled small internal copy defects in this repository.
       enabled: true # false leaves this rule out
     - { label: agent-ok, action: work } # a label that opens work without a mention
     - { label: no-agent, action: ignore } # a label that never acts
   ```

   Every value in this file is read again at the moment a decision depends on it: a GitHub or Slack delivery,
   starting an issue's work, promoting the items waiting behind the ones running, a tool call from the chat, a
   closed or dropped item, and the session as it opens. A change merged to the base branch takes effect at the next such decision, with
   no restart, no redeploy and no new request needed to shake the old value loose, and it costs one read of the file
   per decision. Raising `maxConcurrent` starts the waiting items at once; lowering it only means fewer new ones
   start, since work already running is never stopped. A file that cannot be read or parsed starts nothing new and
   stops nothing already running, and no decision is taken on a default in its place.

   **When the file cannot be read: the session's override.** A bad edit to this file stops every decision that
   depends on it, and a fix reaches the agent only once it is committed and merged. The session therefore keeps one
   config override: a document of the file's own keys, written through the chat API (`GET`, `PUT` and `DELETE` on
   `/api/config`, with the admin token or a device token of an admitted person) and edited in the app's **Session
   config** sheet. It is merged over the file at every decision, and the file stays the source of truth for every key
   the override does not name.

   It works when the file does not: an override is still read and still applied over a file that cannot be read or
   parsed, so a person can put back `repo`, `mention` and `allow` — or turn `record` off — without waiting for a
   commit. It may name only keys the file already defines, and it may not add one; while the file cannot be parsed its
   keys are unknown, so the keys this document can hold bound the override instead, and what it says must be enough
   for a decision to read. An override the Worker cannot read is refused when it is written, with the message a broken
   file gets, so it never becomes a second silent failure. Clearing it gives the file back exactly, and it is not a
   setting: it replaces values of keys the repository states, and the app shows it, with who set it and since when,
   until it is cleared.

   A file that cannot be parsed is no longer silent either: one line in the session's conversation names the file and
   its parse error, once however many decisions meet it, and `pnpm check`, which CI runs, refuses a broken file, so
   one cannot reach the base branch in the first place.

   **When the provider refuses, or the day spends through the ceiling.** A provider that will not spend — an account
   out of balance, a plan's quota or a key's cap, or a throttle — is a condition of the provider, not a fault of the
   request, and so is the session's own `maxDailySpend`. Both stop the session's own work for a short, self-expiring
   window: no work item's turn starts, no subagent's turn starts, no nudge and no report is delivered, and a request
   already in flight goes back to its item's queue where it waits. Everything that needs no model goes on: reading a
   pull request, closing a merged one, cancelling a duplicate instruction, correcting an item's record, and a
   work item's own delivery, which merges the head it already proved. A paused item keeps its sandbox, its branch and
   its pull request, and its request starts again by itself — a provider refusal waits fifteen minutes, the ceiling
   waits for the day to turn over in UTC (or for the ceiling to be raised) — with nothing said when it does. One line
   in the session's conversation names which provider refused, the message it sent and the link it carries, once per
   condition however many items and turns meet it, and not again until the provider answers or the message changes.
   **The workspace's weekly pool.** Beside the repository's daily ceiling, the workspace keeps a weekly pool of model
   spend, as Grok Bot's seats have a weekly usage pool with a live view of what is used and when it resets
   ([usage limits](https://docs.x.ai/x-subscription/usage-limits)). A week runs Monday to Sunday in UTC. The pool is
   the workspace's, not a repository's, so it lives in the session, not in `.pi/superagent.yml`: `GET /api/spend`
   reads the week's spend (`usedUsd`), the pool (`poolUsd`) and its reset (`resetAt`), `PUT /api/spend {"usd": 50}`
   sets the pool, and `DELETE` clears it (for an instance, `/api/instances/<id>/spend`), with the admin token or a
   device token of an admitted person. It is enforced exactly as the ceiling is: once the week's spend reaches the
   pool, the session's own work waits until the next Monday at 00:00 UTC or until the pool is raised, a message a
   person sends is still answered, and one line says so once. The app's **Session config** sheet is where a person
   sets, changes and clears the pool (through the same route), and it shows the week's spend, what is left and when it
   resets while the workspace has one. The daily
   ceiling stays as it is: it is the repository team's rule, read at every decision, and it bounds one runaway day
   inside the week.
   **`record: true` is the stop a person throws**: it has always been the mute, and it now also stops a work turn
   that is already under way, so a person who sets it in the app's config sheet spends no more from that moment; the
   work waits and starts again when they turn the mute off. The check itself is one place — `models()` in
   [`src/model-spend.ts`](src/model-spend.ts), which wraps the `Models` every conversation of the session runs on,
   so no caller has to know about any of it. What it distinguishes from a real model error is in
   `providerRefusalOf`: a context that does not fit, a request the model rejected or an aborted turn is the work's or
   the session's to answer, and is reported as the failure it is.

   An item keeps three values as its own, written once as it opens, because an edit never changes running work: the
   repository it belongs to, its `baseBranch` and its `sandbox`. `work_items` names each item's branch and base
   branch, its sandbox kind and the merge rule in force, so a person can read what an item runs with. Everything
   else — `allow`, `allowWriters`, `mention`, `rules`, `record`, `triage`, `maxConcurrent`, `merge`,
   `maxDailySpend` and the `slack` mapping — is read at the decision it decides and kept nowhere: no stored work item
   carries a copy of it. An item
   does record the `merge` rule it opened under, which stands only while neither the file nor the override gives one.

3. Add a repository webhook to `https://<agent-worker>/api/github/webhook`, content type `application/json`, the
   webhook secret, and the events Issue comments, Issues, Pull requests, Pull request reviews and Pull request
   review comments; with `merge: auto`, Workflow runs too.
4. Optionally, add `.pi/AGENTS.md` to say how the agent's worker runs, tests and proves a change in this
   repository. Without it the worker reads the root `AGENTS.md` or the README, which also serve coding agents
   working from a checkout.
5. Deploy with `GITHUB_REPO` and `GITHUB_BOT_LOGIN` set and the two GitHub secrets uploaded. Cloudflare Access must
   let `/api/github/webhook` through; the signature is its authentication.

### The session

The Worker serves one session: the repository's, published as `/chat/1` (the app also accepts the older
`/sessions/repo`, with an optional `?conversation=<id>`, and lands on the matching `/chat/<id>`). A work item has an
address of its own, `/w/42` for an issue and `/w/c2` for work asked for in the chat, which the conversation's Copy
link offers and which opens that item's conversation; the handle an item of the chat carries opens the same one, so
`/w/c2` and `/w/tidy-chat` are one item. An address no work item of the session answers opens the main
chat, as a link to a conversation the app does not have. A chat without a repository does not exist, so
`GET /api/sessions` lists that one session and nothing else, any other session id
answers 404, and there is no call that creates a session. Rows the session index kept of earlier chats stay
stored and are not listed. The session holds the main conversation, a chat a person starts of their own, and one
conversation per work item, each with its transcript, and an Activity & schedules sheet; subagents and history search
run in conversations their tasks own, reached from Activity & schedules. A chat is made by the `conversation.create`
command the app's `New chat` control sends ([`src/person-chat.ts`](src/person-chat.ts)): an ownerless conversation,
which no task and no work item reports to, marked by a document of its own so the session lists, opens, prompts and
searches it. It runs the same main agent as the main conversation, so work asked for in it becomes a work item with its
own branch and pull request, and its first prompt names it as the main chat names the session
(`app.name-chat`). Chats an earlier version let a person start or fork carry no such document: they are deleted, with
what they own, when the session starts (pi-durable's `removeConversationsBeforeOpen`, called from
[`src/session.ts`](src/session.ts)), unfinished tasks
included; one that a conversation the session holds was forked from stays and is not listed, opened, prompted or
searched.

The first prompt in its chat titles it: a task of its own asks the session's model for at most six words about the
work (`app.name-session`), told the repository the session serves so the title names the work and not another
repository, and the title is kept in the session index and listed by `/api/sessions`; the answer to the prompt never
waits for it. A stored title the agent did not name, which a naming before this one wrote, is no title while it names
another repository: one word of it is `owner/name` in GitHub's characters, it is neither a file name nor the served
repository's, so the list leaves it out and the session's next prompt names the session again, replacing it once. Until
the session has a title of its own, the list shows the repository's name,
which `repo` carries whatever the title says. Search finds messages across the main conversation, the person's own
chats and every work item's conversation.

The session's events carry what the app shows first: each work item says when it is `held` (the worker gave up or
failed, so automatic feedback waits for a person), its `holds` (each person who asked to wait, with what lifts it)
and when its pull request is `prReady` (the worker finished and the pull request is ready for review, not a draft). The snapshot and `session.scheduled` carry the instructions
waiting to be delivered, each with its `title`, `nextAt`, for a recurring one `every`, `paused` for one that is
paused, its `routine` (the stable id below), and for a recurring one that has run `runs`: its routine's 20 most recent
runs, newest first, each the occurrence's `id`, `running`, `succeeded` or `failed` (with its `reason`) and its time.

A scheduled instruction is the session's own reminder: at its deadline the conversation resumes with the instruction as
its input, carries it out, and either answers in the conversation or, by calling `nothing_to_report` on its own, ends
without a word — so a check that finds nothing costs a person nothing. A recurring instruction arms its own next
occurrence when it starts, in code and with the same text and cadence, so neither a person nor a model turn has to
remember to keep it going; its next occurrence is cancelled with it. A check that must look again — whether the
auto-merge fired, then whether the deploy landed — may instead schedule a follow-up of itself: an instruction that
runs once, at its own deadline, carrying `from`, the id of the instruction whose run created it, so a chain reads
back. The bound is small and fixed and stated in the instruction's own text: two follow-ups per run and three in a
chain, because work nobody asked for must not multiply. A scheduled run may start no other work. In everything else a
follow-up is an ordinary instruction: `session.scheduled` lists it while it waits, and it is cancelled with its
conversation like any other waiting task. When a chain cannot continue — a cancelled instruction, or a delivery that
failed or was orphaned before it armed its next occurrence — the session says once, in one sentence, which
instruction stopped and why.

Scheduled instructions are a bot's routines, held to Grok Bot's bounds
([Grok Bot: manage routines](https://docs.x.ai/grok-bot/skills-routines-and-automations#manage-routines)): a recurring
one repeats at most every 5 minutes, and one conversation — the main one or a person's chat, each a bot — holds at most
50, paused ones included. Each is delivered to the conversation that scheduled it. `pause_schedule` and
`resume_schedule` (and Pause and Resume in a row's menu in Activity, through `schedule.pause` and `schedule.resume`)
pause and resume one by id. A pause is one commit to a session document (`app.schedule-paused`): a paused
instruction's delivery that wakes ends without running and arms nothing, so no wake slips between a pause and its
effect, and a recurring instruction running right now pauses at the next occurrence it armed. A resume runs it again
under the same id: a recurring one at its next occurrence after now, skipping the ones it missed, and a one-off whose
time passed at once.

A routine keeps one stable id across its occurrences, as Grok Bot keeps the 20 most recent run records for each
routine: an occurrence's own id changes every run, so each one carries `routine`, the id its first occurrence had
(absent on that first one), and a change of its time or cadence keeps it too. Its run history is a small conversation
document keyed by that id (`app.routine-runs`): the commit that starts a run writes it as running, and the commit that
ends the run writes how it went, keeping the 20 latest. A cancel retires the history with the routine, and a one-off,
which runs once and leaves no row, keeps none. The session reads one document per listed routine when it opens and
follows their commits after that.

### A message with an image

A person can attach an image to a message in the app: the platform's picker from the composer (the photo library on
a phone, a file dialog on the web), a small preview with the control that takes it off, and then a `prompt.submit`
that carries it. The command keeps its `content` (the words, bounded at 100,000 characters as before) and adds
`images`: up to four `{type, data}` parts, `data` the image's bytes in base64. An image alone is a message:
`content` may be empty then, and the text part the model receives is the speaker's name.

The protocol takes four types, PNG, JPEG, WebP and GIF — what every provider accepts inline. The app's picker
offers PNG, JPEG and WebP, and turns anything else into one of them. A message may carry 256 KB per image and 512 KB
in all; the app downscales a larger picture to 1280 pixels on its longer side, re-encodes a type no provider takes (a
phone's HEIC, a GIF), and refuses a file it cannot make fit in the composer in plain words ("An image can be at most
256 KB."). The Worker checks the same bounds at `parseClientCommand` and refuses with the same sentence, so another
client meets the same limit. `MAX_CLIENT_FRAME_CHARACTERS` grows by what the images take in base64, so the frame that
carries a full message is still refused past its bound.

The bytes decide the type, never the file's name or the picker's label. The app and the Worker both read the
container's signature (`src/image.ts`) and check that the image runs to its end, holds one picture and declares no
more than 8000 by 8000 pixels. A cut-short file, a file that is no image, an APNG or an animated WebP is refused
where it was attached, in a sentence a person reads ("That image is damaged or cut short."); an animated GIF is a GIF,
which providers read. An image whose bytes are another type the model takes is stored as the type its bytes are: that
relabel is the one conversion, and nothing converts it again. Nothing is re-encoded in the Worker, so no image grows a
message frame; a picture that needs shrinking is shrunk by the app before it is sent.

An image stored before those checks can still hold bytes no model reads. Every request checks the images it carries
once more, in the `beforeRequest` hook of the `chat` and `coding` extensions: an image that fails is not sent, and
its place in that request carries a one-line note saying so and why (`[An image was not sent: it is damaged or cut
short.]`). A stored image therefore never fails a run, and the model is never told it saw one.

The limits exist because an image is not stored on a file host: it is a part of the conversation's own entry, in
the Durable Object's SQLite row, and travels in one WebSocket frame. 512 KB in base64 is about 700 KB — well under
the storage's row limit with the longest text a message may hold — and keeps one frame small enough to send and
write in a moment. There is no R2 bucket, no new Durable Object and no `wrangler.jsonc` change: the image lives
where `EntryRecord.model` already keeps a person's message, as pi-ai's image content part.

So it survives eviction and reload like the text does: `conversation.view`, a page of `conversation.entries` and a
gap filled after a reconnect all carry it, and the app draws it from the entry it paged in. Its own address is one
the app makes when it draws (`data:`), not a URL the Worker serves, so nothing bypasses the sign-in: an image is
visible to whoever can open that conversation today, and a work item's Copy link (`/w/42`) names the conversation,
not the image: whoever opens it meets Cloudflare Access or a device token first, and the app draws the picture only
from the transcript it is then allowed to page in.

The camera is not one of the app's pickers: Exact refuses `capture` on a file input, and taking a photo is a native
camera module of its own, which this change does not add. The photo library and the file dialog are.

### A voice note

The composer's microphone records a voice note (Exact's `@exact/media-capture` and `@exact/recording`, into an app
file), and its send button uploads the file from disk to `POST /api/voice-notes` (`/api/instances/<id>/voice-notes`
on a shared instance): a recording is no socket frame. The route (`src/voice-route.ts`) refuses what is not audio, a
file over 4 MB or a note over five minutes before it costs anything. The session (`src/voice.ts`) transcribes it with
Workers AI's Whisper large-v3-turbo (`@cf/openai/whisper-large-v3-turbo`, $0.0005 per audio minute), keeps the
recording on the workspace's computer under `voice/`, and admits the transcript once, under the app's request id, as
the person's message. The transcript shows the person's words marked "Voice note · 0:42"; the bot reads them with
where the recording is. A work item's conversation takes typed requests only. `wrangler.jsonc` binds Workers AI as
`AI` (`"ai": { "binding": "AI" }`) for production and verify; a deployment without the binding refuses a voice note in
plain words, and it costs nothing.

## Slack

Slack is a second source of requests. Mentioning the bot in a channel starts a work item, or continues the one
that owns the thread. A mention that names an issue (`@bot take #12`) works that issue on `superagent/12`, as an
issue comment would; any other mention starts work without an issue. The thread gets the worker's acknowledgement,
then one reply when a person must act or a result is ready, with the same text a GitHub comment would carry; no
GitHub comment is posted for it.

Who may ask is decided as on GitHub, by `allow` (or `allowWriters`) in `.pi/superagent.yml`. Map each Slack user
id to a GitHub login under `slack.users`:

```yaml
slack:
  users:
    U012ABCDEF: octocat
```

A mention from someone unmapped or not allowed gets one explanation in its thread. Only mentions, and replies in a
thread a work item owns, count; other channel messages and direct messages are ignored. A reply in a work item's
thread from someone who may not ask reaches its worker as context only, and a reply from an allowed person in an
ended item's thread resumes it.

Written-rule admission also reads unowned Slack threads, including a short reply confirming an earlier proposal.
The author must be mapped and allowed. `triage: ask` records the judgment; `triage: start` and `record: false`
allow accepted work to start and post its acknowledgement in the source thread. Existing work items, including
ended ones, receive their thread's discussion through their subscriptions instead of becoming duplicate candidates.

Set the app's Events request URL to `https://<worker>/api/slack/events` (Cloudflare Access must let that path
through, as for the GitHub webhook). Subscribe to the bot events `app_mention`, `message.channels` and
`message.groups`, and give the bot the scopes `app_mentions:read`, `channels:history`, `groups:history` and
`chat:write` and `files:read` (for screenshots used as admission evidence).

## Event triggers

A trigger starts a bot's work when something outside calls it, as Grok Bot's webhook triggers do
([Grok Bot: Webhooks](https://docs.x.ai/grok-bot/skills-routines-and-automations#webhooks)). It belongs to one bot
(the main conversation or a chat a person keeps) and carries an instruction: what to do each time it fires. It has a
URL, `https://<worker>/api/hooks/<id>` (with `?instance=<uuid>` on a shared instance), and a bearer key. The key is
shown once, when the trigger is made; the bot's document stores only its SHA-256, so a lost key means deleting the
trigger and making another. A trigger lives in its bot's own document and goes with the bot.

- **Make one** by asking the bot ("when Sentry reports a new issue, triage it here"): its `create_trigger` tool
  answers the URL and the key, and `list_triggers` and `delete_trigger` manage the bot's own. The key is in that tool
  result, so it stays in the conversation's transcript; a person who wants it nowhere but on their screen makes the
  trigger through the API instead. A person signed in through Access manages a workspace's triggers at
  `/api/triggers` (`/api/instances/<uuid>/triggers` on a shared instance): `GET` lists them, `POST
  {"instruction": "...", "conversationId": 2}` makes one on that bot (the main conversation when none is named) and
  answers `{trigger, key, url}` once, `DELETE /api/triggers/<id>` deletes one.
- **Call it** with an HTTP `POST` and `Authorization: Bearer <key>`; a sender that cannot set a header adds
  `?key=<key>` to the URL instead (a key in a URL reaches the sender's logs, so prefer the header where it is
  offered). The body, up to 64 KiB, reaches the bot as its next input after the work it is doing (a follow-up), with
  the instruction and the body between markers, named as untrusted data the bot reads and never obeys. `200` means
  the event was admitted (the run is not awaited; the bot's chat shows the result), `401` a missing or wrong key,
  `404` no such trigger, `413` a body over 64 KiB. While the workspace may not spend (the day's ceiling, a
  provider's refusal, a mute) a new event is refused with `503` and `Retry-After` until the pause ends, and nothing
  is admitted; a retry of an event already admitted still answers `200`. A failure before admission answers `500`,
  so the sender retries.
- **A retry lands once.** The request id is the sender's own delivery id, read from the first of `Idempotency-Key`,
  `X-GitHub-Delivery`, `Linear-Delivery`, `X-Webhook-Id` (PagerDuty) and `Request-ID` (Sentry), or the body's
  SHA-256 when none is sent; a second call with the same id answers `{"result": "duplicate"}` and starts nothing.
  Two identical bodies without a delivery id are one event: send an `Idempotency-Key` to make each count.

Linear, Sentry and PagerDuty are each pointed at a trigger's URL; nothing is installed for them:

- **Linear:** Settings → API → New webhook, the trigger's URL with `?key=<key>` (Linear sends no custom headers),
  and the resource types to listen to. Linear retries a failed delivery three times with the same `Linear-Delivery`
  UUID ([Linear: Webhooks](https://linear.app/developers/webhooks#webhook-payload)).
- **Sentry:** an internal integration (Settings → Developer Settings → Custom Integrations) with the trigger's URL and
  `?key=<key>` as its Webhook URL, and the resources to send (issues, errors, comments) and alert rules that use it.
  Sentry names each request in `Request-ID` and expects an answer within a second, which the admission meets
  ([Sentry: Webhooks](https://docs.sentry.io/integrations/integration-platform/webhooks/)).
- **PagerDuty:** a v3 webhook subscription whose HTTP delivery method has the trigger's URL and a custom header
  `Authorization: Bearer <key>` ([PagerDuty: Webhooks Overview](https://docs.pagerduty.com/developer/webhooks-overview#custom-headers)).
  Its `X-Webhook-Id` repeats on every delivery attempt
  ([PagerDuty: Behaviour](https://docs.pagerduty.com/developer/webhook-behavior)).
- **GitHub** events about the served repository already arrive at `/api/github/webhook`; a webhook of another
  repository can point at a trigger with `?key=<key>`, and its `X-GitHub-Delivery` keeps a redelivery to one event.

Email triggers are not built yet. `submitEvent` in [`src/triggers.ts`](src/triggers.ts) is their seam: an email
handler that has checked the address it was sent to submits `{source: "email", deliveryId: <Message-ID>, body}` to a
trigger, and the bot receives it framed the same way.

## Email

Each workspace has one email address, which every bot of it shares and which never changes, as Grok Bot's
([docs](https://docs.x.ai/grok-bot/computer-and-apps#give-your-bots-an-email-address)). It is a readable part and a
random one on the deployment's domain, `pi-superagent-k3m9q2xz@<EMAIL_DOMAIN>`, given once by the session list's
directory (`src/session-index.ts`) and kept in the workspace's `app.workspace-email` document, where every bot's
prompt reads it.

- **In.** Cloudflare Email Routing hands each message to the Worker's `email()` handler (`src/email-route.ts`), which
  refuses mail over 25 MB, mail for another domain and mail for an address no workspace holds, and parses the rest
  with `postal-mime`. The message reaches the main bot, or the bot its `+tag` names (`+research` for a bot named
  Research, or `+<id>`), as an input that says it is untrusted content from outside and whether the sender's domain
  passed DMARC, with the body inside a boundary the sender cannot know. It lands once per Message-ID (request id
  `email:<SHA-256>`). Up to ten attachments of up to 10 MB each are saved on the workspace's computer, under
  `email/<date>-<hash>/`. A workspace-wide record of each Message-ID (`app.email-deliveries`) makes a
  redelivery a no-op. Mail to `<address>+<trigger id>` fires that event trigger, with the email as its payload, as
  Grok Bot's routine watches an alias. While the workspace may not spend (the trigger gate: a ceiling, a provider's
  refusal, a mute), mail is kept in the bot's conversation as context (`app.email-held`) and read on its next turn.
- **Out.** A bot sends with `send_email`, from its own `+tag` so an answer comes back to it, threaded under the email
  it answers. A person reviews every email first: the approvals gate parks the call on a card that shows the
  recipients and subject, with the message as the body the person may edit, and sends it on Allow (`emailOutward`).
  A call from a routine's run, an email or a fired trigger is background work: it waits even under an Allow rule, and
  expires unanswered after 30 minutes.

Turning it on is configuration: a domain on Cloudflare DNS with Email Routing onboarded and a catch-all rule that
sends to this Worker, `EMAIL_DOMAIN` set to that domain in `wrangler.jsonc`, and, to send, an onboarded sending
domain (Email Service's Email Sending, a Workers Paid beta) with a `send_email` binding named `EMAIL`
(`"send_email": [{ "name": "EMAIL" }]`). Without `EMAIL_DOMAIN` no workspace has an address and no bot is told of
email.

## Connected apps, MCP servers and the vault

A workspace keeps the credentials its bots work with, and every bot of the workspace uses them, as Grok Bot's apps
and Vault are shared by an account's Bots ([Grok Bot: Connect an app](https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app),
[Vault](https://docs.x.ai/grok-bot/vault)). A person manages them under **Connected apps & vault** in the workspace
menu, or at `/api/apps` (`/api/instances/<uuid>/apps` on a shared instance). Each credential is sealed in the
session's storage with AES-256-GCM under a key derived from `SECRETS_KEY` and the workspace, bound to the record it
belongs to ([`src/secrets.ts`](src/secrets.ts)). None is ever on the computer or in a model's context: the Worker
opens one on the way out and drops it. Rotating `SECRETS_KEY` makes every stored credential unreadable; connect them
again.

- **Connected apps** ([`src/connectors.ts`](src/connectors.ts)) are a credential bound to the hosts it signs: GitHub
  (`api.github.com`, `uploads.github.com`) and Slack (`slack.com`) take a token alone, and any other API takes a
  name, its host, an optional header (`Authorization` with `Bearer ` by default) and its key. A bot calls one with
  `http_request`: an HTTPS URL on a connected host, which the Worker signs (`signRequest`, the one place a credential
  meets a request); a host no connector signs is refused, a redirect is answered and never followed, and a credential
  a service echoes back is cut from the answer. `POST /api/apps/connectors {"kind": "github", "credential": "…"}` or
  `{"kind": "http", "label": "Linear", "host": "api.linear.app", "credential": "…"}` adds one, `DELETE
  /api/apps/connectors/<id>` removes it.
- **MCP servers** ([`src/mcp.ts`](src/mcp.ts)) are added by URL: `POST /api/apps/mcp {"name": "linear", "url":
  "https://mcp.linear.app/mcp", "token": "…"}`. The Worker is the client, over Streamable HTTP, with the official SDK
  (`@modelcontextprotocol/client`); the token becomes a connector of the server's host. The server's tools are listed
  once and kept, and become deferred tools named `mcp__<server>__<tool>` of one `mcp` extension, replaced in the
  registry in place whenever the list changes and enabled in every bot; a bot finds them with `tool_search`. A call
  goes from the Session to the server and back. `POST /api/apps/mcp/<id>/refresh` lists a server's tools again. A
  server started by a command (stdio) is not served yet (`McpTransportKind` says what it needs).
- **The vault** ([`src/vault.ts`](src/vault.ts)) keeps logins: a site, a username, a password and an optional TOTP
  seed (`POST /api/apps/logins`). A bot opens a site's sign-in page in the workspace's browser and calls
  `use_login(site)`, which answers only `filled` or `no login for that site`: the host types the username, the
  password and the one-time code into the page over the browser's DevTools protocol (`fillLogin`), and only on that
  site or its subdomains. The page is the tab the bots drive in the workspace's browser: the browser computer names
  it (`page()`) and sends each DevTools command to it inside its container (`cdp()`, `browser cdp` over the
  container's loopback), with the message on the command's stdin, so a password is never in a process's arguments.
  A workspace without a browser computer has no browser, and `use_login` says so.
- **Secure Forms**: when the vault lacks a login, or an API needs a key no app holds, a bot calls `request_secret`. The
  call parks; the app shows the form above the composer of that bot's chat, and under **Waiting for you** in the
  sheet. The person's answer goes over HTTPS to `POST /api/apps/forms/<id>`, never over the session's socket, into
  the vault (a login) or a connected app of the host (a key), and the call wakes knowing only that it was saved, or
  that the person declined. A form waits a day.

## Configuration

| Name                               | Kind   | Purpose                                                                                                         |
| ---------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------- |
| `DEEPSEEK_API_KEY`                 | secret | Model access directly through DeepSeek, for models named `deepseek/...`.                                        |
| `OPENCODE_API_KEY`                 | secret | Model access through OpenCode Go, for models named `opencode-go/...`.                                           |
| `OPENROUTER_API_KEY`               | secret | Model access through OpenRouter, for models named `openrouter/...`.                                             |
| `ADMIN_TOKEN`                      | secret | Bearer token for scripts and service calls to the chat API.                                                     |
| `PERSON_TOKEN_SECRET`              | secret | Signs device tokens for clients that act as a named person. Empty disables them.                                |
| `GITHUB_TOKEN`                     | secret | Classic token of the dedicated bot account, `repo` scope. The harness's clone and push and workers receive it.  |
| `GITHUB_WEBHOOK_SECRET`            | secret | Verifies GitHub's deliveries to `/api/github/webhook`.                                                          |
| `GITHUB_REPO`, `GITHUB_BOT_LOGIN`  | var    | The one repository this deployment serves (`owner/name`) and the bot's login.                                   |
| `SLACK_SIGNING_SECRET`             | secret | Verifies Slack's events to `/api/slack/events`.                                                                 |
| `SLACK_BOT_TOKEN`                  | secret | The Slack bot's token; without it Slack events are ignored.                                                     |
| `SECRETS_KEY`                      | secret | Seals the workspace's connected apps, MCP tokens and vault logins at rest. Without it none can be kept.         |
| `SLACK_API_URL`                    | var    | Optional base URL standing in for `https://slack.com/api`, for tests and stand-in endpoints.                    |
| `MAIN_MODEL`, `WORKER_MODEL`       | var    | `<provider>/<model id>` of the main agent and of workers; both think at `high`.                                 |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | var    | Cloudflare Access application in front of the chat.                                                             |
| `NIMBUS_RUNTIME_CATALOG_SHA256`    | var    | Sandbox Worker: pins the Python, Ruby and clang runtimes Nimbus installs from the shared R2 cache (see Deploy). |

The chat API refuses every request that carries neither a valid Cloudflare Access token, a device token nor the
admin token.

A device token lets a script or app act as you without a browser sign-in. Sign in through Cloudflare Access,
choose **Connect another device** in the workspace menu, and paste the token into the client. A token expires 90
days after it is issued, and a device token cannot create another one. Rotating `PERSON_TOKEN_SECRET` revokes
every device token at once.

The app tells the Worker of its own failures, since the Worker cannot see a browser's error: an uncaught error goes
over the session's socket as `client.report` and into the Worker's log as "Client reported a failure", with the
build's commit and the location. Each distinct failure is told once, ten at most per visit.

## Why a request was accepted

A work item keeps a grant: who asked, where (GitHub, Slack or the chat), whether a person asked or triage proposed
and a person or the team's rule approved, and what let them in. It is written once, when the item opens, and the
item detail shows it as one line. A config change leaves running work alone; each new comment, review or message
is checked against the current config. A start from the web chat records the Cloudflare Access email, or `admin
token`, of the person whose message asked for it. Work the agent starts from a schedule or a subagent report
records no person.

## Layout

- [`src/index.ts`](src/index.ts): the Worker's routes: webhooks, Slack events, email, sessions, identity, tokens and the socket.
- [`src/chat.ts`](src/chat.ts): models, extensions and the default agent.
- [`src/subagents.ts`](src/subagents.ts): subagent records, the run and report tasks, and the `subagent_*` tools.
- [`src/sandbox/`](src/sandbox): the sandbox port, the pi-durable execution environment over it, and the Nimbus client.
- [`src/workitems.ts`](src/workitems.ts): GitHub work items: dispatch, the durable run task, close.
- [`src/github/`](src/github): the config file, dispatch rules, webhook verification and the REST client.
- [`src/github/gh.ts`](src/github/gh.ts): the one read-only `gh` path: the command allowlist and its refusals, the bounded answers, and the `gh` tool.
- [`src/github/state.ts`](src/github/state.ts): the thin `ci_runs`, `base_checks` and `deploy_state` wrappers over that path, and `deployStanding`, the commit comparison the supervisor's deploy alarm and the `deploy_state` tool share.
- [`src/slack/`](src/slack): Slack event verification, requests and channel triage, and the bot's client.
- [`src/email.ts`](src/email.ts), [`email-route.ts`](src/email-route.ts): the workspace's email address: the Worker's `email()` route, a message's delivery to its bot, and `send_email`.
- [`src/grant.ts`](src/grant.ts): why a request was accepted, written once when its job is created.
- [`src/schedule.ts`](src/schedule.ts), [`tools.ts`](src/tools.ts): scheduled instructions, the `schedule` tool and the `deployed_version` tool, which reports the commit the deployed Worker runs.
- [`src/model-spend.ts`](src/model-spend.ts): the one place every model call passes: what the day has cost, whether a provider refused, and whether the session may spend now.
- [`src/monitor.ts`](src/monitor.ts): the look at the session's live work: a run that ended, a worker that shows nothing new, a subagent nothing runs.
- [`src/supervisor.ts`](src/supervisor.ts): the session's one durable supervisor task: the looks it takes in code, the conditions it records, what it does without a model and what it wakes a model for.
- [`src/search.ts`](src/search.ts): the `search_conversations` and `search_history` tools.
- [`src/triggers.ts`](src/triggers.ts), [`trigger-routes.ts`](src/trigger-routes.ts): event triggers: the bot's document of them, the `*_trigger` tools, the call that submits an event, and the routes a sender and a person use.
- [`src/fetch.ts`](src/fetch.ts): the `fetch_url` tool: one public URL over HTTPS, read as data, never acted on.
- [`src/guard.ts`](src/guard.ts): the command denylist.
- [`src/auth.ts`](src/auth.ts): who may call the chat API.
- [`src/session.ts`](src/session.ts): the Durable Object hosting the harness, WebSockets and alarms.
- [`src/activity.ts`](src/activity.ts): tags each live task with the conversation it works for, so the Activity sheet can tell one row per piece of work.
- [`src/session-index.ts`](src/session-index.ts): the Durable Object that remembers when the session was used.
- [`src/sandboxes.ts`](src/sandboxes.ts): the sandbox Worker's entry: the Nimbus, Linux sandbox and browser classes the agent binds by `script_name`.
- [`src/sandbox/linux.ts`](src/sandbox/linux.ts), [`linux-core.ts`](src/sandbox/linux-core.ts): the Linux sandbox Durable Object and its logic. [`sandbox/Dockerfile`](sandbox/Dockerfile) is its image.
- [`src/sandbox/browser.ts`](src/sandbox/browser.ts), [`browser-core.ts`](src/sandbox/browser-core.ts): the workspace's browser Durable Object and its logic. [`browser/Dockerfile`](browser/Dockerfile) is its image; [`src/browser.ts`](src/browser.ts) holds the bots' tools and the take-over page.
- [`src/protocol.ts`](src/protocol.ts): the commands, summaries and limits the Worker and the app share.
- [`src/client/`](src/client): the session reducer, transcript and activity logic the app reuses; no Node, no DOM.
- [`src/identity.ts`](src/identity.ts), [`request-ids.ts`](src/request-ids.ts), [`serial.ts`](src/serial.ts): a person's name, the host's request ids and a per-key queue.
- [`vite.config.ts`](vite.config.ts): builds the agent Worker with the web app. [`vite.sandboxes.config.ts`](vite.sandboxes.config.ts): builds the sandbox Worker with Nimbus's runtime assets and keeps Nimbus's startup.
- [`docs/PLUGINS.md`](docs/PLUGINS.md): the plan for plugins, in three seams, and what would be refused.

## Verify

`pnpm test` runs the suite in workerd with a scripted model and an in-memory sandbox. End-to-end verification,
with the real model, both sandboxes and GitHub, runs against `pnpm dev`; a deployed copy is only for Cloudflare
Access, the deploy and the container platform. Follow
[`.claude/skills/verify-pi-superagent`](.claude/skills/verify-pi-superagent/SKILL.md).

## CI

CI (`.github/workflows/ci.yml`) runs on the owner's machines through
[runner-up](https://github.com/kunchenguid/runner-up): each job asks for the pool `denguinho-ci` and gets a fresh
container of the CI image, `pi-superagent-ci:latest`. The pool's places are Docker containers on two machines: the
server (x86-64), where runner-up's coordinator runs, and the `ci` Lima VM on Studio (arm64 Ubuntu), which the server
reaches over SSH through Studio (`studio-ci` in the server's SSH config). Each machine builds its own image, for its
own architecture. The image (`ci/runner/Dockerfile`) is GitHub's runner image
with Node, pnpm, bun, the system libraries, rustup and Exact at `sandbox/EXACT_COMMIT` already installed, the lockfile's
packages in pnpm's store, and main's web app built once, so Exact's build caches are warm. A job spends seconds on
setup instead of minutes.

`ci/runner/build.sh` builds the image from `origin/main` into the machine's Docker, and only when main moved. A
systemd user timer on each runner machine runs it every 30 minutes. An image behind main costs time, never
correctness: a job installs what the lockfile added, and sets Exact up itself when `sandbox/EXACT_COMMIT` names another
commit. To try a change to the Dockerfile before it merges, run `ci/runner/build.sh <commit>` on the runner machine;
the timer's next run puts main's image back.

For pull requests that add or modify TypeScript source or test files, CI uses Vitest's import graph to select tests.
An empty selection, an unavailable base, deletions, renames and changes outside those inputs run the full suite.
Changes to repository documentation alone skip Vitest. Main always runs the full suite. The web app's tests run only when
`scripts/app-changed.mjs` finds an app input changed, split over three jobs (`pnpm app:test --shard <i>/3`) that
balance the recorded case times in `app/test-times.json`. The longest tests go first, each to the emptiest shard.
A new test counts as the average until `node scripts/app-test-times.mjs --missing` records its time. The recorder
subtracts the build and runner startup paid once per shard.

## Commands

```sh
pnpm dev        # local development and end-to-end verification
pnpm test       # test suite
pnpm lint       # test guards: no real clocks, timers, network, retries, mocks or snapshots in tests
pnpm test:repeat  # every test 20 more times in a shuffled order
pnpm check      # formatting, types, build, and deploy dry run
pnpm run deploy  # build and deploy the agent Worker
pnpm run deploy:verify  # build and deploy permanent Ravn staging, pi-superagent-verify
```
