# pi-superagent

pi-superagent is a workspace of permanent bots. A person opens a workspace in the web app and talks to its main bot
and to chats of their own; every bot works on the workspace's own computer, a sandbox whose files last across
conversations, restarts and days. A bot remembers what a person asks it to keep, saves the way it did a task as a
skill, runs routines on a schedule, starts work when an outside service calls one of its triggers, and hands requests
to the workspace's other bots. A workspace may also serve a GitHub repository through the GitHub connector. The agent
confirms a request once, stays quiet while it works, and writes again only when it needs a decision, cannot finish,
or a result is ready.

That last sentence is the whole design. The guiding document is [PHILOSOPHY.md](PHILOSOPHY.md), DeepSeek's
philosophy by way of their [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype):
take as little human attention as possible, and give as much value as possible. Every feature, message and screen
here is judged by the attention it costs. The product follows xAI's Grok Bot
([ADR 0001](docs/adr/0001-bots.md), [the parity research](docs/research/grok-bot-parity.md)).

Under the hood it is a chat conversation in a Cloudflare Durable Object, built on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), with tools that execute
in [Nimbus](https://nimbus-os.dev/docs/) sandboxes. It started from the
[pi-durable-cloudflare](https://github.com/earendil-works/pi-durable-cloudflare) sample (MIT), and is modeled on
[pi-superagent](https://github.com/aicodewith-team/pi-superagent), a port of DeepSeek's prototype.

## Workspaces

A workspace is one `Session` Durable Object ([`src/workspaces.ts`](src/workspaces.ts)). Its name says which kind it
is, and a name is never migrated:

- `repo:<owner/name>`: the workspace of the repository this deployment serves (`GITHUB_REPO`), through the GitHub
  connector. Production's data lives here.
- `workspace:<uuid>`: a workspace a person created, which serves no repository.
- `instance:<uuid>`: a retired shared instance's workspace. Shared instances are gone; an operator can erase what earlier versions stored of
  a selected instance (see [Retired shared instances](#retired-shared-instances)).

The bots, the computer, memory, skills, routines, triggers and settings are the same in every workspace. The GitHub
connector is the one difference: a workspace that serves a repository reads it through the read-only `gh` path, and
its sandboxes clone it with the bot's token added on the way out.

The coding agent that turned issues and mentions into work items, branches and pull requests has left the core
(ADR 0001): there are no work items, no pull request watch, and no admission or triage any more; Slack reaches a bot
as a mention or a direct message (see Slack below).
What a workspace kept of them is under [Sessions from before the coding agent left](#sessions-from-before-the-coding-agent-left).

## The pieces

- **Main agent.** The workspace's main conversation is its primary bot, its point of contact. It answers, does the
  work on the workspace's computer, starts subagents for work that runs on its own, and follows what it started. In a
  workspace that serves a repository it reads GitHub through **one generic read-only `gh` path**
  ([`src/github/gh.ts`](src/github/gh.ts)): `gh` runs one allowed command line with the bot's own account already
  signed in — `gh api` (any GET of GitHub's API), `gh run list`, `gh run view [--log-failed]`, `gh pr view` and
  `gh issue view` — and answers with the command, its output cut to a bounded size with the cut visible, and
  GitHub's own words and exit code when it fails. A command that would write, authenticate as another account, read
  another repository or fall outside that list is refused in plain words, and nothing is run. Nothing is polled, and
  a refusal or a rate limit is reported as one. A workspace with no repository has no `gh` tool.
  Only the workspace of the repository the deployment is built from is told that the repository is its own code:
  its tools, its extensions and its prompt are files there, and the Worker it runs in is that repository's
  deployment, at the commit `deployed_version` reports. Asked what it can do, it reads those files before calling a
  capability unavailable.
- **Memory.** The main conversation and every chat keep a memory across conversations ([`src/memory.ts`](src/memory.ts),
  [ADR 0001](docs/adr/0001-bots.md)): lasting rules a person gives ("from now on…"), preferences, facts about them, and
  a dated log of the work. The agent saves with `remember` on its own and says nothing about it, removes a note with
  `forget` when asked, and reads the memory in its prompt before every request. A few facts every conversation needs,
  such as a person's name and time zone, are shared across the session. Memory is a document of the conversation, so
  it survives an eviction and goes when the conversation is deleted; it never holds a password, token or card number.
- **The workspace's computer.** The session keeps one Nimbus sandbox of its own, `<session>-computer`
  ([`src/computer.ts`](src/computer.ts), [ADR 0001](docs/adr/0001-bots.md)): the main conversation and every chat a
  person starts run the coding tools there (Code Mode over `read`, `write`, `edit` and `bash`, behind the same
  guard), in every workspace, a repository's included, and they share its files across conversations, restarts and
  days. No task releases it, and a fork of a conversation that runs on it runs on it too. The app's **Computer
  settings** sheet (`GET /api/machine`, or under `/api/workspaces/<id>/`) shows its disk,
  used of the 10 GB a Nimbus sandbox holds, and offers Grok Bot's
  [Recover and Reset](https://docs.x.ai/grok-bot/computer-and-apps#update-recover-or-reset-the-computer), each
  confirmed first: `POST …/machine/recover` ends every command, shell and server running on it and keeps every file
  (Nimbus saves each write as it lands, so there is nothing left to save first), and `POST …/machine/reset` erases it
  (Nimbus `destroy`): files, installed tools and servers go, the skills' files are written back from what the
  session saved, the MCP servers started by a command start again on it and are asked for their tools, and it starts otherwise empty; a skill it could not write and a server that did not answer are named in its answer, the app and the main conversation. One runs at a time; a second answers 409. Neither touches the conversations, the browser's
  sign-ins, connected apps or the vault, which live outside the computer, and a line in the main conversation says
  which ran and who ran it. When a bot used the computer, the supervisor's next look reads its disk (`df`); at 90% it
  wakes the main conversation's bot once, with the biggest files and folders and their sizes (`du`), to tell the
  person and offer to delete them, deleting nothing without the person's yes in the chat. It says so again only after
  the disk fell below 85% and filled again.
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
  Nothing is cached, and the link stays out of other sites' `Referer`. A page published with `embed` also shows
  inside the bot's message, framed from the person's grant, which the app asks for over its own signed-in socket
  (`library.grant`), so a native app without an Access cookie frames it too; a republish frames the new snapshot (a
  shared link may be framed by nothing, `frame-ancestors 'none'`). Its script may `parent.postMessage(text, "*")`: the text waits under the page until the
  person presses Send, then goes to the bot that made the page as a message marked as from the page, which counts as
  background work and answers no approval ([ADR 0001](docs/adr/0001-bots.md)).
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
  the container. Each bot (a conversation) has a screen of its own, as Grok Bot's do
  ([docs](https://docs.x.ai/grok-bot/computer-and-apps.md)): a window of the one Chrome, opened on its first browser
  call, with an agent-browser session (`--session bot<id> --pin-tab`) pinned to its tab. Bots browse in parallel, a
  bot's own calls run one at a time, no bot can take another's tab, and cookies and sign-ins stay shared. The object
  keeps which tab is whose and the page each showed when Chrome last closed: after an idle stop or a restart, a bot's
  next call opens its screen again on that page and tells it so. Every clean close of Chrome closes the bots' windows
  first, since Chrome opens the windows it had again as it starts. Closing or deleting a conversation closes its
  screen. `browser_take_over` gives the person a link, `/api/computer/?chat=<id>` (or
  `/api/workspaces/<id>/computer/?chat=<id>`), where they watch the live screen, brought to the front on that bot's
  window, and use it to sign in, pass a CAPTCHA or a second factor; a list there brings another bot's screen to the
  front. The Worker proxies Voxl behind the app's own sign-in, and Voxl has no password to leak. The app shows that call as a `Take over` button
  beside what the bot asks, and the workspace menu's `Open the computer's screen` opens the same page, on the open
  chat's screen, at any time. The page also restarts the browser and signs it out of everything. The container's disk is ephemeral, so every stop closes Chrome over CDP (which writes its cookies)
  and keeps the profile, without caches, in the object's SQLite storage, and every start puts it back: sign-ins last
  across the 10-minute idle stop, restarts and days. A passkey stays on the person's own device and cannot be used
  through the screen. The image links x264 (GPL) and is never published.

  **Teach a task** on the same page records a demonstration ([`src/sandbox/browser-record.ts`](src/sandbox/browser-record.ts),
  [`src/teach.ts`](src/teach.ts)): the person says what they will show and does it once, for up to ten minutes. The
  browser's object holds one DevTools connection to Chrome (relayed in the image on port 9223, which only the object
  reaches): the screen of the bot it is for, which comes to the front, and every tab opened from it, get a binding and a
  small script on each document that reports clicks, changes, submits and Enter, with the value typed except in a
  password field or one named like a secret; other bots working on their own screens meanwhile are not recorded. Each page the person reaches
  gets a JPEG picture. The steps and pictures are kept in the object's SQLite as they arrive, and a restart of the
  object connects a new recorder. When the person stops (`POST …/computer/record/stop`), the recording becomes their
  message to the main bot (or the one `?chat=<id>` names): the steps in words and up to four pictures, with all of it
  on the computer under `demonstrations/`. The bot drafts a skill, shows it, and saves it with `save_skill` once the
  person approves. No video and no paid service: Voxl's MP4 would need frames cut out of it, and gives no actions.

- **Subagents.** `subagent_spawn` starts a background conversation with its own Nimbus sandbox (files, shell, git,
  node, python). The main agent keeps chatting; it does not wait or poll.
- **Reports.** A subagent's transcript and tool calls never enter the main agent's context. The main agent sees the
  task it wrote, short milestone reports sent with `report_to_parent` (`progress` at most once a minute per
  subagent, `blocked` with one question, `ready`, `failed`, `dropped`), and the final result, cut to 2,000
  characters. A `blocked` report and the final result wake the main agent. `subagent_result` reads the full
  transcript on demand.
- **The sandbox.** Nimbus (WebAssembly on Workers) is the workspace's computer and every subagent's sandbox: cheap,
  instant, and limited to the runtimes it ports. It runs in the sandbox Worker, one `NimbusSession` Durable Object per
  sandbox (see Deploy). The Linux container sandbox the work items ran in is retired: its class was deleted with every
  sandbox of it.

  The agent's own `gh` reads do not run in a sandbox: [`src/github/gh.ts`](src/github/gh.ts) is a read-only command
  path in the Worker that speaks GitHub's API with the bot token, so one look costs one request rather than a
  container. The computer has no token and no `gh`. Everything a workspace's Nimbus sandbox sends goes out through
  the sandbox Worker's `ComputerEgress` ([`src/sandbox/egress.ts`](src/sandbox/egress.ts)), which asks the workspace's
  Session to sign it (`signEgress`): a read of a connected app's host (a GET or HEAD, and on Slack only its reading
  methods) gets that connector's header, and git's transport on github.com gets the GitHub connector's token as git's
  password, so git on the computer clones and pushes private repositories with no token on the computer. Any other
  request to a connected app, a `POST`, `PUT`, `PATCH` or `DELETE` of its API, leaves unsigned and the service refuses
  it: the computer runs without approval, so a write that acts as the person who connected the app goes through
  `http_request`, which asks a person first. Plain TCP and TLS sockets pass through it unsigned; a STARTTLS upgrade is
  refused under an egress.

- **Guard.** The computer's tools and subagents run without approval prompts, so a denylist blocks dangerous `bash`
  calls (sudo, `rm -rf /`, force pushes, `curl | sh`, credential reads). It is a safety net; the sandbox is the
  boundary.
- **Code Mode.** The conversations on the workspace's computer and background subagents use `codemode` to call
  `tools.read`, `tools.edit`, `tools.write`, and `tools.bash`, and return just the results they need. The script runs
  in a stateless QuickJS object in the sandbox Worker; the session still authorizes and records each tool call, and
  the tools still use the assigned sandbox. Reporting and the main conversation's other tools stay direct. For text
  files, `tools.read` returns `text` and `diagnostics` separately, including any continuation notice. Image results
  still go straight to `image()`.
- **Durability.** Every step is a pi-durable task with a checkpoint. After an eviction the object reopens its
  SQLite storage and continues; request IDs keep each task and each report delivered once. The detail, and what a
  repeat costs, is under [What survives an eviction](#what-survives-an-eviction).

## What survives an eviction

The session is one Cloudflare Durable Object whose storage is SQLite, and every model call and tool call is a
pi-durable task with a checkpoint. While work can run the object keeps its alarm armed, so an instance the platform
evicts is started again and resumes from the last checkpoint rather than from the request. This is what the eviction
tests establish: `test/eviction.test.ts` and the "when the host dies" tests in `test/subagents.test.ts`, which die at
each phase boundary; `test/recovery.test.ts`, which evicts a real Durable Object and lets the alarm start it again.
`docs/durability.md` is the audit behind this section.

- **Work continues where it stopped.** A turn whose answer is already committed is not asked of the model again; a
  subagent resumes at its report; a scheduled delivery resumes at its instruction; the supervisor sleeps and looks
  again. A model request the host died during is retried by the object itself, so a provider may be asked twice; the
  answer the run keeps is the one that landed, and a partial answer a cut-off request streamed is kept as an aborted
  entry rather than as a second answer.
- **What repeats is found again.** Every submission carries a request id, and a repeat finds the settled submission
  of that id: one answer to a person's message, one report to the main agent, one delivery of a scheduled
  instruction, one handoff to another bot, one event from a trigger.
- **What is not exactly once.** A `bash` call the eviction cut off is reattached to the command the sandbox is still
  running, keyed by the call, so its output is read instead of the command running twice; a sandbox that cannot
  reattach means the model is told the call was interrupted. What a command writes outside the host, such as a push
  or a request to another service, is the command's own: the harness does not dedupe it.
- **A host that keeps dying is not silence.** After `settings.restartLimit` cut-offs in a row a task ends instead of
  running again: the person's message settles `unanswered` with its reason, and the main conversation is told. A
  scheduled delivery retries with a growing wait and says so when it gives up.

What these tests do not prove: the sandboxes and GitHub are fakes here, so no test runs a real sandbox or reads a
real repository.

## How the agent behaves

A bot confirms a request once, stays quiet while it works, and writes again only when it needs a decision, cannot
finish, or a result is ready ([PHILOSOPHY.md](PHILOSOPHY.md)). A scheduled instruction's run that finds nothing worth
saying calls `nothing_to_report` and ends without a word, so a check that finds nothing costs a person nothing.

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
  (`approval_rules`, which asks first before it adds an Allow rule, removes one or turns Auto Review off), in the
  app's `Approval rules` sheet (the `approval.rules` command, which refuses the same loosening changes with code
  `confirm` until the person confirms them in the platform's own alert), or with Always allow on a card. Ask first wins over Allow automatically. Auto Review is on by default.

### Extensions a bot writes

A bot can give itself a tool by writing `extensions/<name>.js` on the workspace's computer and calling
`load_extension` ([ADR 0003](docs/adr/0003-extensions-and-laptops.md), [`src/extensions.ts`](src/extensions.ts)). The
call parks on an extension card that shows the code, or the change since the person last approved it, with Load or
Deny. The approval is pinned to the code's SHA-256: every call of the extension's tools reads the file again, and an
edited file refuses to run until the person approves the change. The module runs in a Worker Loader isolate (the
`LOADER` binding) with no network and no secrets, and acts only through the bot's own tools
(`await tools.bash({ command })`), so the approvals gate applies to each call it makes; a call that needs the person's
approval is refused there, since the extension cannot wait for an answer. Its tools, named `<extension>_<tool>`, belong
to the bot that wrote it; subagents load none. A template carries the bot's extensions as approved, and an import
writes no file: the copy's setup shows the code, and the bot writes and loads it once the importer agrees.

### The session supervises its own work

The session's supervision is harness code, not a prompt: one durable supervisor task per session
([`src/supervisor.ts`](src/supervisor.ts)), asleep between the looks it takes and carried across an eviction by the
one alarm the session arms. Its next look is always armed — as the session opens, from its alarm, and whenever the
harness reports nothing armed, such as after a fault — and it stays armed whether or not anything is watched. A
session that finds nothing armed repairs that itself at the next opportunity and, if it cannot, says once in one
sentence that it has stopped watching: a session that watches nothing never looks healthy. It looks every five
minutes, the session's own default rather than a setting, with no GitHub request and no model turn. No cap ends it.

Each look, in code:

- reports, once, a subagent its record calls running that no task runs any more, to the conversation that started
  it, so a bot that waits for a result it will never get is told;
- cancels the later of two scheduled instructions that would do the same thing: the same words, in the same
  conversation, on the same cadence in the same timezone, or due at the same instant when one-off reminders. Two
  reminders with the same words at different hours are two jobs, and both wait. A chain's own next occurrence is a
  job of its own, so the routine it belongs to keeps running. A cancellation the session makes itself says once, in
  one sentence, which instruction stopped and why; one a person asked for is answered where they asked;
- says once, to the main conversation, when a recurring instruction's chain cannot continue — its delivery failed or a
  deploy no longer carries its kind of task and nothing is armed for it — naming the instruction and why. A chain that
  carried on through a failed run says nothing.

Everything it decides comes from state the session already stores, and everything it did is recorded in session
storage: a look that finds the same condition again, and an instance restarted in the middle, act nothing twice and
wake nobody twice. It writes one quiet machine line when it acted, and nothing at all when nothing was wrong.

This is a default, not a setting: a team that wants none removes the `ensure` call from
[`src/session.ts`](src/session.ts), which nothing else depends on, and the cadence is `SUPERVISOR_INTERVAL_MS` in
[`src/supervisor.ts`](src/supervisor.ts).

## Talking to a workspace

- **In the app.** The main conversation is `/chat/1` of the workspace; `New chat` starts a chat of the person's own,
  which runs the same main agent on the same computer. Anyone who can open the workspace can ask its bots for work.
- **From a schedule.** A bot that is asked to do something later or again schedules an instruction, which reaches
  it at its deadline (see [The session](#the-session)).
- **From another bot.** `message_bot` hands a request to another bot of the workspace (see the pieces above).
- **From an outside service.** An event trigger's URL starts a bot's work when something outside calls it (see
  [Event triggers](#event-triggers)).

### Closing or deleting a chat

Ask the main chat to close a specific chat, for example “Close chat 123.” Closing a chat ends it and keeps its
transcript.

“Delete chat 123” permanently removes that inactive transcript from the session's live storage when the session
can restart without interrupting work. The main chat and conversations with dependent forks or owned conversations
are protected. Deleting a chat does not remove copies of messages already sent elsewhere.

### Forking a conversation

A person who wants the work to go another way from a point in a conversation forks that message: they tap the quiet
`⋯` on a message, which reveals its exact time and one `Fork from here` action. The fork is a conversation of its own
that keeps the history up to that message and runs where its parent runs, on the workspace's computer, so a
direction can be tried without disturbing the chat it came from ([`src/fork.ts`](src/fork.ts)). It is listed under
`Forks` in the sidebar and named by its first request, so a person can open it again after leaving it.

The fork opens a field for what to do differently, in the place the composer sits, with `Cancel` beside the primary
action; the primary action stays disabled until the direction has words, so a fork with no direction starts nothing.
The direction is the fork's first message. A message a fork cannot take — a tool result shown alone, a tool call with
no words of its own, a line the host wrote — reveals its time and offers no fork, and a fork the server refuses says
why in the app's own error line. The same request repeated finds the fork it made instead of making a second one.

### Sessions from before the coding agent left

A workspace that ran work items before still holds their documents, their tasks and their conversations, and none of
that code exists any more. The session retires them as it opens ([`src/retired-work.ts`](src/retired-work.ts)):

- every task of a work-item kind that is still live (a run, a triage, a delivery, a hand-back expiry) is aborted. Its
  definition is gone, so pi-durable settles it `orphaned` and runs nothing of it; left alone it would stay blocked on
  its missing definition for good.
- the conversation each stored work item ran in, and the triage conversation, become history: they stay listed and
  readable, and a person's message there is refused, as one to any closed conversation is.
- the documents stay where they are, read by nothing but this. Rewriting them would gain nothing and lose the record
  of what was done; a branch or pull request a work item left on GitHub is a person's to finish.

Every step is idempotent, and the recovery test opens a session with work items in flight and finds it open without
errors and the items retired. The Linux sandboxes the work items ran on were deleted with their class.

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

### The browser's container locally

The workspace's browser runs `browser/Dockerfile` in local Docker. On Linux, rootless Docker
(`dockerd-rootless-setuptool.sh install`) runs it beside a rootful daemon; start the Worker against it with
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
takes several minutes once. The CI image offers a preinstalled checkout through `EXACT_CACHE`.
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
  Worker through the Access bypass on `/api/sessions`, `/api/identity`, `/api/workspaces` and `/api/devices` (see Deploy), where the Worker itself
  checks the device token.

## Deploy

The agent is two Workers. `pi-superagent` (`wrangler.jsonc`) runs the sessions and serves the web app;
`pi-superagent-sandboxes` (`wrangler.sandboxes.jsonc`, `src/sandboxes.ts`) runs the sandboxes its bots use, the
Nimbus sandbox (`NimbusSession`) and the workspace's browser (`BrowserComputer`), which the agent binds by
`script_name`. They
change at different rates and need opposite things from a deploy. A session's work waits durably and outlives a
reset, so the agent takes new code at once (`code_update_strategy: immediate`): a fix reaches a busy session without
waiting for it to go idle. A sandbox's build or push would not outlive a reset, so the sandbox Worker leaves a working
object on its old code until it goes idle, for up to an hour, and deploys only when what it ships changed.

Both need the Workers Paid plan (Nimbus uses Worker Loader and facets; the browser uses Containers). Deploying
the sandbox Worker builds `browser/Dockerfile`, so Docker must be running. The sandbox Worker deploys first: the agent
binds its classes.

```sh
pnpm sandboxes:deploy                                                                            # the sandboxes
pnpm run deploy && pnpm exec wrangler secret bulk .dev.vars                                      # the agent and its web app
pnpm sandboxes:deploy                                                                            # again: retires what the agent stopped binding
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
once, and a deploy of the agent never resets a sandbox. A rollback of the agent takes effect at once. Cloudflare refuses a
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
Dependabot proposes each release as a weekly pull request. Another deployment, for another repository, is the same two
deploys under their own Worker names and `GITHUB_REPO`, the agent's `script_name` naming its own sandbox Worker.

### Cloudflare Access

Put Cloudflare Access in front of the agent Worker:

1. A self-hosted application for the Worker's hostname, with an allow policy for the people who may chat and, for
   scripts, a service-auth policy for a service token.
2. A second self-hosted application for the chat API paths `<hostname>/api/sessions`, `<hostname>/api/identity`,
   `<hostname>/api/workspaces` and `<hostname>/api/devices`, with a bypass policy for everyone. On those paths the Worker is the gate: it
   accepts a device token, the admin token, or the sign-in cookie Access gave the browser, and refuses everything else
   with 401. Creating a device token (`/api/tokens`) and the app's pages stay behind the first application.
3. Add `<hostname>/api/hooks` to the bypassed paths too: an event trigger's sender presents the trigger's bearer key,
   Slack signs its events with the Slack app's signing secret, which the Worker checks, and an app's sign-in comes back
   to `/api/hooks/oauth/callback` with a one-time state and a cookie of the browser that started it (see
   [Event triggers](#event-triggers), [Slack](#slack) and [Connected apps](#connected-apps-mcp-servers-and-the-vault)). Managing triggers (`/api/triggers`) stays behind
   the first application.
4. One more for `<hostname>/api/p`, with a bypass policy for everyone: a bot's page opens there by its link alone, a
   share token or a short-lived grant the signed-in `/api/pages/<id>` hands out, which the Worker checks. A page's
   own files load from a sandboxed page that carries no cookie, so Access must not stand in front of them.
5. Deploy with `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the first application's
   audience tag), for example `wrangler deploy --var ACCESS_TEAM_DOMAIN:… --var ACCESS_AUD:…`.

### Retired shared instances

The app opens at `/` with a person's workspaces and bots. The old GitHub App and model setup pages are retired.
With an admin bearer, `GET /api/sessions/retired-instances` lists legacy instance IDs. To erase an approved instance,
call `DELETE /api/sessions/retired-instances/<id>`. The directory removes that instance after releasing its session,
computer, browser profile, templates, email address, sealed credentials and reserved repository. Confirm the ID
has disappeared from the list. Any GitHub App registered in GitHub is a separate resource.

To reset the served repository's workspace, send an admin bearer and the body `{ repository, requestId }` to
`POST /api/sessions/repo/reset`. Use the exact repository name and a UUID. Reusing the UUID checks or resumes the
same reset. The repository opens again with a fresh Main bot and its deployment defaults.

## Serve a repository

A workspace serves a repository through the GitHub connector: the repository this deployment is built for
(`GITHUB_REPO`, the `repo:<owner/name>` workspace). The connector
gives the workspace's bots two things and nothing else: the read-only `gh` path in the Worker (see the pieces above),
and git transport in the sandbox Worker, which clones and pushes with the bot's token added on the way out, so the
token never reaches a sandbox.

1. Invite the bot account to the repository with read access, or write access for a bot that pushes.
2. Deploy with `GITHUB_REPO` set and `GITHUB_TOKEN` uploaded to the agent Worker, whose session adds it to git's
   transport as it leaves the sandbox Worker.
3. Optionally, describe in the repository's `AGENTS.md` or README how to run and test it: a bot that works on it reads
   them, as any coding agent working from a checkout does.

Nothing else is configured in the repository: no file there decides what the agent does, and no webhook delivers its
events. A webhook of the repository can still start a bot's work through an [event trigger](#event-triggers).

## Workspace settings

A workspace keeps two settings in its own storage ([`src/settings.ts`](src/settings.ts)), written through the API
(`GET`, `PUT` and `DELETE` on `/api/config` or `/api/workspaces/<id>/config`, with the
sign-in, the admin token or a device token) and edited in the app's **Workspace settings** sheet:

```yaml
# The most the workspace may spend on models in one UTC day, in US dollars; absent is no ceiling.
maxDailySpend: 25
# The mute: when true, the workspace records what it would do and acts on nothing.
record: false
```

A document that names any other key is refused, with the key it does not know, so a typo is said rather than
silently ignored; a value that is not a number of dollars, or `record` that is neither true nor false, is refused the
same way, and the settings stay as they were. Clearing them gives back the defaults: no ceiling, and not muted. The
app shows who set them and since when. A document an earlier version stored as the repository's config override is
read the same way: its other keys were about work items, and are not read.

**The workspace's weekly pool.** Beside the daily ceiling (`maxDailySpend` in the workspace's settings), the
workspace keeps a weekly pool of model spend, as Grok Bot's seats have a weekly usage pool with a live view of what is
used and when it resets ([usage limits](https://docs.x.ai/x-subscription/usage-limits)). A week runs Monday to Sunday
in UTC. The pool lives in the session: `GET /api/spend` reads the week's spend (`usedUsd`), the pool (`poolUsd`) and
its reset (`resetAt`), `PUT /api/spend {"usd": 50}` sets the pool, and `DELETE` clears it (for a person's
workspace `/api/workspaces/<id>/spend`), with the admin token or a
person's sign-in. It is enforced exactly as the ceiling is: once the week's spend reaches the pool, the session's own
work waits until the next Monday at 00:00 UTC or until the pool is raised, a message a person sends is still answered,
and one line says so once. The app's **Workspace settings** sheet is where a person sets, changes and clears the pool
(through the same route), and it shows the week's spend, what is left and when it resets while the workspace has one.
The daily ceiling bounds one runaway day inside the week.

**When the provider refuses, or the day spends through the ceiling.** A provider that will not spend — an account out
of balance, a plan's quota or a key's cap, or a throttle — is a condition of the provider, not a fault of the request,
and so is the workspace's own `maxDailySpend`. Both stop the workspace's own work for a short, self-expiring window: no
turn starts, no subagent's turn starts, no report is delivered, and a request already in flight waits. Everything that
needs no model goes on. A provider refusal waits fifteen minutes, the ceiling waits for the day to turn over in UTC
(or for the ceiling to be raised), and the work starts again by itself with nothing said when it does. One line in
the main conversation names which provider refused, the message it sent and the link it carries, once per condition
however many turns meet it, and not again until the provider answers or the message changes. **`record: true` is the
stop a person throws**: it also stops a turn that is already under way, so a person who sets it spends no more from
that moment. The check itself is one place — `models()` in [`src/model-spend.ts`](src/model-spend.ts), which wraps
the `Models` every conversation of the session runs on, so no caller has to know about any of it. What it
distinguishes from a real model error is in `providerRefusalOf`: a context that does not fit, a request the model
rejected or an aborted turn is the work's to answer, and is reported as the failure it is.

### The session

The app serves the repository's workspace under `/repo`, its main bot at `/repo/chat/1` (the app also accepts the older
`/chat/<id>` and `/sessions/repo`, with an optional `?conversation=<id>`, and lands on the matching `/repo/chat/<id>`). `GET /api/sessions` lists that one session and nothing
else, and any other session id answers 404. Rows the session index kept of earlier chats stay stored and are not
listed.

A person also makes workspaces of their own, which serve no repository (ADR 0001, [`src/workspaces.ts`](src/workspaces.ts),
[`src/workspace-routes.ts`](src/workspace-routes.ts)). `POST /api/workspaces` makes one (`{name?, id?}`; a client that
sends its own `id` can repeat the request safely), `GET /api/workspaces` lists the signed-in person's, and
`/api/workspaces/<id>/` answers the calls the repository's workspace answers under `/api/`: `sessions`, the
socket at `sessions/repo`, `identity`, `config` and `triggers`. Each one is the `Session` named `workspace:<id>`; the
directory (`SessionIndex` `workspace-directory`) records whose it is, and another person's answers 404. Its settings are
its own, kept in its storage: `maxDailySpend` and `record` (the mute), and nothing else; its triggers' URLs carry
`?workspace=<id>`. It gets no GitHub client, and its prompt does not call any repository its own code: only the
workspace of the repository the deployment is built from says that. The app opens one at `/ws/<id>/chat/1` and lists
the person's workspaces, the repository's among them, in the workspace menu.

`/` puts the person's own bots first, as Grok Bot's first launch does
([get started](https://docs.x.ai/grok-bot/get-started#3-meet-your-first-bot)): the app opens the workspace they had
open last, else their newest, else makes their first one and opens its main bot, which greets them with what it can do
and a few first tasks to send. Coming back to `/` afterwards lists their workspaces.

A session holds the main conversation and the chats a person starts of their own, each with its transcript, and an
Activity & schedules sheet; subagents and history search
run in conversations their tasks own, reached from Activity & schedules. A chat is made by the `conversation.create`
command the app's `New chat` control sends ([`src/person-chat.ts`](src/person-chat.ts)): an ownerless conversation,
which no task reports to, marked by a document of its own so the session lists, opens, prompts and searches it. It
runs the same main agent as the main conversation, on the same computer, and its first prompt names it as the main
chat names the session (`app.name-chat`). Chats an earlier version let a person start or fork carry no such document: they are deleted, with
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
which `repo` carries whatever the title says; a workspace with no repository shows the name its person gave it.
Search finds messages across the main conversation and the person's own chats.

The session's snapshot and `session.scheduled` carry the instructions
waiting to be delivered, each with its `title`, `nextAt`, for a recurring one `every`, `paused` for one that is
paused, its `routine` (the stable id below), and for a recurring one that has run `runs`: its routine's 20 most recent
runs, newest first, each the occurrence's `id`, `running`, `succeeded` or `failed` (with its `reason`) and its time.

A scheduled instruction is the session's own reminder: at its deadline the conversation resumes with the instruction as
its input, carries it out, and either answers in the conversation or, by calling `nothing_to_report` on its own, ends
without a word — so a check that finds nothing costs a person nothing. A recurring instruction arms its own next
occurrence when it starts, in code and with the same text and cadence, so neither a person nor a model turn has to
remember to keep it going; its next occurrence is cancelled with it. A check that must look again — whether a job
finished, then whether its result arrived — may instead schedule a follow-up of itself: an instruction that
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
visible to whoever can open that conversation today, and a conversation's Copy link names the conversation, not the
image: whoever opens it meets Cloudflare Access or a device token first, and the app draws the picture only from the
transcript it is then allowed to page in.

The camera is not one of the app's pickers: Exact refuses `capture` on a file input, and taking a photo is a native
camera module of its own, which this change does not add. The photo library and the file dialog are.

### A voice note

The composer's microphone records a voice note (Exact's `@exact/media-capture` and `@exact/recording`, into an app
file), and its send button uploads the file from disk to `POST /api/voice-notes`
(`/api/workspaces/<id>/voice-notes` in a person's workspace): a recording is no socket frame. The route (`src/voice-route.ts`) refuses what is not audio, a
file over 4 MB or a note over five minutes before it costs anything. The session (`src/voice.ts`) transcribes it with
Workers AI's Whisper large-v3-turbo (`@cf/openai/whisper-large-v3-turbo`, $0.0005 per audio minute), keeps the
recording on the workspace's computer under `voice/`, and admits the transcript once, under the app's request id, as
the person's message. The transcript shows the person's words marked "Voice note · 0:42"; the bot reads them with
where the recording is. `wrangler.jsonc` binds Workers AI as
`AI` (`"ai": { "binding": "AI" }`) for production and verify; a deployment without the binding refuses a voice note in
plain words, and it costs nothing.

## Slack

A person mentions a bot in a Slack channel or thread, or sends it a direct message, and the bot answers in the
thread, as Grok Bot's Team Bots do ([Grok Bot: Add it to Slack](https://docs.x.ai/grok-bot/create-a-team-bot#add-it-to-slack),
[Team Bots](https://docs.x.ai/grok-bot/team-bots)). The workspace connects a Slack app it owns
([`src/slack.ts`](src/slack.ts)):

- **Setup.** In Settings → Connected apps & vault, the Slack section shows the workspace's events URL,
  `https://<worker>/api/hooks/slack` (with `?workspace=<uuid>` on a workspace a person
  created), takes the app's signing secret into a masked field, and picks the bot that answers (the main
  bot by default; a bot that is archived or deleted falls back to it). The signing secret is sealed with
  `SECRETS_KEY` like every other secret and never shown again. The app's bot token (`xoxb-…`) is the Slack connector
  (Add → Slack below it), which signs the host's requests to `slack.com`. The same screen's API is
  `POST /api/apps/slack {"signingSecret": "…", "bot": 2}` (either field) and `DELETE /api/apps/slack`.
- **In.** Slack's Events API calls the events URL, which sits under `/api/hooks`, so the Cloudflare Access bypass the
  event triggers use already lets it through. Every request is verified before its body is read
  ([Slack: Verifying requests](https://docs.slack.dev/authentication/verifying-requests-from-slack)): `X-Slack-Signature`
  must be `v0=` and the HMAC-SHA256 of `v0:<X-Slack-Request-Timestamp>:<raw body>` under the signing secret, compared
  in constant time, and a timestamp more than five minutes away is refused as a replay (`401`). `url_verification`
  is answered with its challenge. An `app_mention` in a channel, or a `message` in a direct message
  (`channel_type: "im"`), reaches the bot; messages from bots, the app's own, edits and other subtypes, and Slack
  Connect channels are ignored with `200`, so Slack does not retry them. A workspace without Slack set up answers
  `404`.
- **One conversation per Slack thread.** A message's thread is its `thread_ts`, or its own `ts` when it starts one;
  each thread is a conversation of its own, owned by the bot it speaks for, so a thread never reads the bot's private
  chats and deleting the bot deletes its threads; a thread keeps the bot it began with. It carries the rules the bot
  was given as shareable (what a template carries), never what the bot or the workspace knows about its person. The message arrives as untrusted content from
  someone outside the workspace (`[slack · untrusted content from outside · <@U…> in …]`, the text inside a boundary
  the writer cannot know), never as the person's permission. It is admitted once per `event_id`: Slack's retries
  (`X-Slack-Retry-Num`) repeat it, and the request id `slack:<event_id>` makes a retry a duplicate. The answer to
  Slack is the admission, not the run, so Slack hears back within its three seconds. While the workspace may not
  spend, a message is kept in its thread as context (`app.slack-held`) and wakes nothing.
- **Out.** When a run in a thread answers, the host posts the answer into the Slack thread as the reply to the person
  who asked: `chat.postMessage` with `thread_ts`, in `markdown_text` (cut at 12,000 characters), with the connector's
  token (an `afterRun` hook of the thread's conversation). When Slack rate-limits the post (`429`), it
  sleeps for the `Retry-After` Slack sends (up to a minute); when Slack fails (`5xx`) or cannot be reached, it sleeps
  five seconds; then it tries again, four times in all.
- **What a thread can reach.** Whoever can mention the Slack app writes to the thread, and nothing proves to the
  workspace who they are, so a Slack thread reaches nothing of the workspace's own: it answers from what the model
  knows, its bot's shareable rules and public web pages (`fetch_url`), and has no computer, browser, files, logins,
  connected apps, MCP servers, memory, history search, schedules, handoffs or `send_email` (the workspace's address
  is not used from Slack threads, as Grok Bot's is not). A request that needs them is answered with a line saying the
  workspace's person can ask in the app. The approvals gate still ends its calls, and a Slack turn is background work
  there. Giving a thread more, as Grok Bot's Team Bots use their owner's apps, waits on deciding who in Slack may ask.

A Slack app for it, from a manifest (api.slack.com/apps → Create New App → From a manifest), with the events URL as
its Request URL; save the signing secret in the app first, so Slack's URL check is answered:

```yaml
display_information:
  name: pi-superagent
features:
  bot_user:
    display_name: pi-superagent
    always_online: true
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - im:history
      - im:read
settings:
  event_subscriptions:
    request_url: https://<worker>/api/hooks/slack?workspace=<uuid>
    bot_events:
      - app_mention
      - message.im
  org_deploy_enabled: false
  socket_mode_enabled: false
```

Install it to the Slack workspace, then add its Bot User OAuth Token as the Slack connector and its signing secret
(Basic Information → App Credentials) in the Slack section. Invite the bot to a channel to mention it there.

## Event triggers

A trigger starts a bot's work when something outside calls it, as Grok Bot's webhook triggers do
([Grok Bot: Webhooks](https://docs.x.ai/grok-bot/skills-routines-and-automations#webhooks)). It belongs to one bot
(the main conversation or a chat a person keeps) and carries an instruction: what to do each time it fires. It has a
URL, `https://<worker>/api/hooks/<id>` (with `?workspace=<uuid>` on a workspace a person created), and a bearer key. The key is
shown once, when the trigger is made; the bot's document stores only its SHA-256, so a lost key means deleting the
trigger and making another. Its email alias, which mail to `<address>+<alias>` fires it by (see Email below), is a
second secret kept the same way and shown with the key, since the trigger's id is in its public URL. A trigger lives
in its bot's own document and goes with the bot.

- **Make one** by asking the bot ("when Sentry reports a new issue, triage it here"): its `create_trigger` tool
  answers the URL to the bot and puts the key only in the result's details, which the app shows the person on the
  trigger's card with a Copy button. No model reads details (pi-ai's provider adapters and pi-durable's compaction
  send a tool result's content alone), the transcript's search skips tool results, and other bots read only what a
  bot writes, so the key reaches none of them; it does stay in the conversation's stored transcript, and a person who
  wants it nowhere but on their screen makes the trigger through the API instead. `list_triggers` and
  `delete_trigger` manage the bot's own. A person signed in through Access manages a workspace's triggers at
  `/api/triggers` (`/api/workspaces/<uuid>/triggers` on a
  workspace a person created): `GET` lists them, each with `expired: true` once its `until` has passed, `POST
  {"instruction": "...", "conversationId": 2}` makes one on that bot (the main conversation when none is named), with
  the limits below as `until`, `match` and `batchMinutes` when it has them, and answers `{trigger, key, emailAlias,
  url}` once, with `email`, the address the alias makes, while the workspace takes email; `DELETE
  /api/triggers/<id>` deletes one.
- **Limit it** with three optional attributes, which `create_trigger` sets and `change_trigger` sets or clears
  (`null`), so the bot is never woken to decide what code can:
  - `match`, checked in code before an event is admitted, before the look for a retry, the spend gate or any file is
    written: `{"from": "acmecorp.com"}` takes only mail whose sender DMARC verified at that domain or a subdomain of
    it (or at that one address, for `cto@acmecorp.com`), and `{"path": "$.workflow_run.conclusion", "equals":
    "failure"}` only a webhook call whose JSON body holds that value there (a number, boolean or `null` compared by
    its JSON text). A call the match turns away answers `200` `{"result": "ignored"}`, so the sender does not retry
    it, and mail it turns away is dropped.
  - `until`, an ISO time with its offset: after it the trigger admits nothing and answers `410`, and the bot's
    `list_triggers` and the API's list say it has expired. It stays until it is deleted.
  - `batchMinutes`, from 1 to 1440: the first event opens a window that a sleeping durable task waits out, the events
    gather in the bot's document meanwhile, and the window's end sends them to the bot as one input that numbers each
    payload. A batch holds at most twenty events and 256 KiB of bodies, and a bot's open batches 1 MiB together (the
    document they gather in is written as one value): an event that would cross a bound sends its batch, or the
    largest open one, at once. Deleting the trigger drops what its batch held. A retry of an event the batch holds or sent lands once.
- **Call it** with an HTTP `POST` and `Authorization: Bearer <key>`; a sender that cannot set a header adds
  `?key=<key>` to the URL instead (a key in a URL reaches the sender's logs, so prefer the header where it is
  offered). The body, up to 64 KiB, reaches the bot as its next input after the work it is doing (a follow-up), with
  the instruction and the body between markers, named as untrusted data the bot reads and never obeys. `200` means
  the event was admitted (the run is not awaited; the bot's chat shows the result), `401` a missing or wrong key,
  `404` no such trigger, `410` a trigger past its `until`, `413` a body over 64 KiB. While the workspace may not spend (the day's ceiling, a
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
- **GitHub:** a repository webhook pointed at a trigger's URL with `?key=<key>` and content type `application/json`,
  and the events to send. Its `X-GitHub-Delivery` keeps a redelivery to one event.

Mail fires a trigger too: mail to the workspace's address with the trigger's email alias as its `+tag` reaches the
trigger's bot framed the same way, with the email as its payload (see [Email](#email)), and its `match` can name the
sender.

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
  redelivery a no-op. Mail to `<address>+<email alias>` fires that event trigger, with the email as its payload, as
  Grok Bot's routine watches an alias; the trigger's id, which its URL carries, fires nothing. While the workspace may not spend (the trigger gate: a ceiling, a provider's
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

## Your own machines

A person can connect their own laptops and desktops to a workspace as more computers beside its cloud computer
(ADR 0003). Each one opens a single outbound WebSocket to the workspace with a device token and listens on no port.
The workspace asks over that socket, and the connector runs what it asks as the person's own user, in their login
shell and with their files and sign-ins.

- **Connect.** Make a device token (**Devices** in the workspace menu), then on the machine, with Node 22 or newer:

  ```sh
  curl -fsS -H "Authorization: Bearer $TOKEN" "$AGENT_URL/api/devices/laptop.mjs" -o laptop.mjs
  PI_SUPERAGENT_TOKEN=$TOKEN node laptop.mjs "$AGENT_URL" [--workspace <id>] [--name <name>]
  ```

  It joins the repository's workspace unless `--workspace` names another, and it takes the host name unless `--name`
  gives one. It reconnects after a drop and stops when the workspace refuses it, as when the device is revoked. On a
  Mac, the app runs the same connector: **Settings → Computer → This Mac → Connect**.

- **What a bot sees.** Every bot of the workspace, Main included, gets `laptop_bash`, `laptop_read`, `laptop_write`
  and `laptop_edit`. Their description lists the machines connected now, each with its OS, shell and home folder, and
  the rule for choosing: the laptop for what only the laptop has (local files, local sign-ins, local apps), the cloud
  computer for everything else. A subagent gets none of them.
- **Every call is approved.** A call on a laptop, a read included, waits in the inbox until the person allows it,
  unless an Auto Review rule allows that command or path (`laptop_bash` with the command, `laptop_read` and the others
  with the absolute path). With Auto Review turned off, calls run without asking, as every other gated tool does.
- **Nothing of the workspace's goes there.** A call carries what to run and where, never an environment. Commands
  get the machine's own environment and the person's own logins, without the connector's token.
- **Offline.** A call to a machine that is not connected ends at once with a result that says so and lists the
  machines that are. The bot does what it can on the cloud computer and tells the person in one line what waits.
- **Where it ran.** A step that ran on a laptop says which, and when a turn used one, its steps on the cloud computer
  say so too. **Settings → Computer** lists the machines connected now.

[`src/laptop/`](src/laptop) holds the protocol, the connector, the Session's side and the tools.

## Connected apps, MCP servers and the vault

A workspace keeps the credentials its bots work with, and every bot of the workspace uses them, as Grok Bot's apps
and Vault are shared by an account's Bots ([Grok Bot: Connect an app](https://docs.x.ai/grok-bot/computer-and-apps#connect-an-app),
[Vault](https://docs.x.ai/grok-bot/vault)). A person manages them under **Connected apps & vault** in the workspace
menu, or at `/api/apps` (`/api/workspaces/<uuid>/apps` on a workspace a person created). Each credential is sealed in the
session's storage with AES-256-GCM under a key derived from `SECRETS_KEY` and the workspace, bound to the record it
belongs to ([`src/secrets.ts`](src/secrets.ts)). None is ever on the computer or in a model's context: the Worker
opens one on the way out and drops it. Rotating `SECRETS_KEY` makes every stored credential unreadable; connect them
again.

- **Apps and accounts** ([`src/apps.ts`](src/apps.ts), [ADR 0002](docs/adr/0002-connectors.md)): an app is an
  entry of the catalog ([`src/catalog.ts`](src/catalog.ts)) or a custom connector (**Remote HTTPS**, **Command**, or an
  **API** of a host, a header and a key), and an account is one sign-in to it, with a label when an app takes several.
  An app is **Connected** when an account works or it needs no sign-in, **Needs auth** until a sign-in finishes, and
  **Disconnected** when the provider refused every account. `GET /api/apps` lists the apps and the catalog;
  `POST /api/apps/catalog/<id>` adds one; `POST /api/apps/custom` adds a custom connector;
  `POST /api/apps/<app>/accounts` starts a sign-in (its answer's `signIn.url` is the link the browser opens) or keeps a
  pasted `token`; `DELETE /api/apps/<app>/accounts/<account>` and `DELETE /api/apps/<app>` sign out, revoking the
  tokens at the provider (RFC 7009); `POST /api/apps/<app>/refresh` lists its tools again and `POST /api/apps/<app>/tools
  {"off": [...]}` turns some off. The last release's `/api/apps/connectors` and `/api/apps/mcp` work for one more, and
  its connectors and servers became apps in place, each account keeping its record's id and sealed token.
- **Signing** ([`src/connectors.ts`](src/connectors.ts)): each account signs what its scope covers, a pasted token its
  hosts and an OAuth token its MCP server's URL alone, and a request is signed by the most specific scope that
  contains it (`signRequest`, the one place a credential meets a request). A bot calls an API with `http_request`
  (`account` picks one of an app's accounts by label); a host nothing signs is refused, a redirect is answered and
  never followed, and a credential a service echoes back is cut from the answer. A write (anything but a GET or HEAD,
  and on Slack any method but its reading ones) asks a person first. The workspace's computer reaches an app through
  its egress, which signs only reads and git's transport with pasted tokens: a write from the computer leaves
  unsigned, and the app refuses it.
- **Sign-in** ([`src/oauth.ts`](src/oauth.ts), [`src/oauth-routes.ts`](src/oauth-routes.ts)): an app's MCP server is
  signed in with OAuth 2.1 as the MCP authorization spec has it, through the MCP SDK's `auth()`: discovery (RFC 9728,
  RFC 8414), the deployment's client ID metadata document (`/api/hooks/oauth/client.json`, public, client name
  `pi-superagent`) where the server takes one and dynamic client registration otherwise (or a custom connector's own
  **Client ID**), PKCE S256 (a server that does not list it is refused), `resource` (RFC 8707) and `iss` (RFC 9207). The
  start link `/api/hooks/oauth/start/<sign-in>` binds the browser with a `__Host-` cookie; the callback checks the
  one-time state, the cookie and the ten-minute expiry, and seals the token set into the account. A token is refreshed
  when it is used within a minute of its expiry, one refresh per account at a time; a refused refresh makes the
  account **Disconnected**.
- **MCP servers** ([`src/mcp.ts`](src/mcp.ts)) are added by URL: `POST /api/apps/mcp {"name": "linear", "url":
  "https://mcp.linear.app/mcp", "token": "…"}`. The Worker is the client, over Streamable HTTP, with the official SDK
  (`@modelcontextprotocol/client`); a server's token is its account, signing its host. The server's tools are listed
  once and kept, and become deferred tools named `mcp__<server>__<tool>` of one `mcp` extension (with an `app_account`
  argument, the account's label, when the app has several accounts, taken out before the call), replaced in the
  registry in place whenever the list changes and enabled in every bot; a bot finds them with `tool_search`. A call
  goes from the Session to the server and back. `POST /api/apps/mcp/<id>/refresh` lists a server's tools again.
  A server started by a command (stdio) runs on the workspace's computer: `POST /api/apps/mcp {"name": "everything",
  "command": "npx -y @modelcontextprotocol/server-everything"}` writes a bridge ([`src/mcp-bridge.mjs`](src/mcp-bridge.mjs),
  Node's own modules only) and its settings to `~/.pi/mcp/`, starts it as a server Nimbus restarts when it fails and
  after a reset, on the first free port from 8700, and adds `http://localhost:<port>/mcp` through the same path. The
  bridge keeps the one stdio session (initialized once, ids of its own) and answers Streamable HTTP as JSON. A URL on
  `http://localhost:<port>` is the workspace's computer: the Session reaches that port through the `NimbusSession`
  binding (the object's `/port/<n>/` route), never through the internet or a public route, so a server a bot started
  there is added by that URL too. Removing a command server ends it on the computer.
- **The vault** ([`src/vault.ts`](src/vault.ts)) keeps logins: a site, a username, a password and an optional TOTP
  seed (`POST /api/apps/logins`). A bot opens a site's sign-in page in the workspace's browser and calls
  `use_login(site)`, which answers only `filled` or `no login for that site`: the host fills the username, the
  password and the one-time code into the page over the browser's DevTools protocol (`fillLogin`), and only on that
  site or its subdomains. Each field is one `Runtime.evaluate` that checks the page's location and writes the value
  (through the input's native setter, with `input` and `change` events) in the same call, so a page that moves to
  another site between two fields gets nothing. The page is the asking bot's screen in the workspace's browser: the browser computer names
  it (`page(bot)`) and sends each DevTools command to it inside its container (`cdp()`, `browser cdp` over the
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
| `SECRETS_KEY`                      | secret | Seals the workspace's connected apps, MCP tokens and vault logins at rest. Without it none can be kept.         |
| `GITHUB_TOKEN`                     | secret | Classic token of the dedicated bot account, `repo` scope: the `gh` path, and git transport the session signs.   |
| `GITHUB_REPO`                      | var    | The repository this deployment serves (`owner/name`); empty, it serves none.                                    |
| `MAIN_MODEL`, `WORKER_MODEL`       | var    | `<provider>/<model id>` of the main agent and of subagents; both think at `high`.                               |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | var    | Cloudflare Access application in front of the chat.                                                             |
| `NIMBUS_RUNTIME_CATALOG_SHA256`    | var    | Sandbox Worker: pins the Python, Ruby and clang runtimes Nimbus installs from the shared R2 cache (see Deploy). |

The chat API refuses every request that carries neither a valid Cloudflare Access token, a device token nor the
admin token.

A device token lets a script or app act as you without a browser sign-in. Sign in through Cloudflare Access,
choose **Devices** in the workspace menu, then **Connect another device**, and paste the token into the client. A
token expires 90 days after it is issued, and a device token cannot create another one.

Each token carries an id the Worker records when it issues it ([`src/devices.ts`](src/devices.ts)): the **Devices**
sheet lists yours with when each was connected, last used and expires, and **Revoke** signs one device out at once,
closing the sockets it holds open, while your other devices stay signed in. Tokens issued before tokens carried an id
stay valid until they expire; they are listed together as **Older devices** once one is used, and **Revoke all older
devices** refuses every one of yours. The same calls serve scripts (`GET /api/devices`, `DELETE /api/devices/<id>`,
`DELETE /api/devices/older`, `POST /api/devices/revoke-others`; see [`src/device-routes.ts`](src/device-routes.ts)),
and the admin token reaches anyone's with `?person=<email>`:

```sh
curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" "$AGENT_URL/api/devices/older?person=ana@example.com"
```

Rotating `PERSON_TOKEN_SECRET` still revokes every device token at once, and the list then shows only the devices
connected since: each token is recorded with a fingerprint of the secret that signed it.

The app tells the Worker of its own failures, since the Worker cannot see a browser's error: an uncaught error goes
over the session's socket as `client.report` and into the Worker's log as "Client reported a failure", with the
build's commit and the location. Each distinct failure is told once, ten at most per visit.

## Layout

- [`src/index.ts`](src/index.ts): the Worker's routes: sessions, identity, tokens, triggers, email and the socket.
- [`src/devices.ts`](src/devices.ts), [`device-routes.ts`](src/device-routes.ts): the device directory every device token is checked against, and the routes that list and revoke a person's devices.
- [`src/workspaces.ts`](src/workspaces.ts), [`workspace-routes.ts`](src/workspace-routes.ts): the kinds of workspace and their names, and the routes of a workspace a person creates.
- [`src/settings.ts`](src/settings.ts): a workspace's settings, the spend ceiling and the mute.
- [`src/chat.ts`](src/chat.ts): models, extensions and the default agent.
- [`src/subagents.ts`](src/subagents.ts): subagent records, the run and report tasks, and the `subagent_*` tools.
- [`src/sandbox/`](src/sandbox): the sandbox port, the pi-durable execution environment over it, and the Nimbus client.
- [`src/github/`](src/github): the GitHub connector: the REST client and the `gh` path.
- [`src/github/gh.ts`](src/github/gh.ts): the one read-only `gh` path: the command allowlist and its refusals, the bounded answers, and the `gh` tool.
- [`src/prompt-identity.ts`](src/prompt-identity.ts): who sent each message, as the Worker verified them, and who a turn answers.
- [`src/fork.ts`](src/fork.ts): a fork the app asks for, from a message into a conversation of its own.
- [`src/retired-work.ts`](src/retired-work.ts): what a session does with the work items an earlier version left.
- [`src/email.ts`](src/email.ts), [`email-route.ts`](src/email-route.ts): the workspace's email address: the Worker's `email()` route, a message's delivery to its bot, and `send_email`.
- [`src/schedule.ts`](src/schedule.ts), [`tools.ts`](src/tools.ts): scheduled instructions, the `schedule` tool and the `deployed_version` tool, which reports the commit the deployed Worker runs.
- [`src/model-spend.ts`](src/model-spend.ts): the one place every model call passes: what the day has cost, whether a provider refused, and whether the session may spend now.
- [`src/supervisor.ts`](src/supervisor.ts): the session's one durable supervisor task: the looks it takes in code and the conditions it records.
- [`src/search.ts`](src/search.ts): the `search_conversations` and `search_history` tools.
- [`src/triggers.ts`](src/triggers.ts), [`trigger-routes.ts`](src/trigger-routes.ts): event triggers: the bot's document of them, the `*_trigger` tools, the call that submits an event, and the routes a sender and a person use.
- [`src/slack.ts`](src/slack.ts): a bot in Slack: the Slack app's signing secret and answering bot, the signature check, a Slack thread's conversation, and the hook that posts its answers.
- [`src/fetch.ts`](src/fetch.ts): the `fetch_url` tool: one public URL over HTTPS, read as data, never acted on.
- [`src/guard.ts`](src/guard.ts): the command denylist.
- [`src/extensions.ts`](src/extensions.ts): extensions a bot writes: `load_extension`, the approved code pinned to its hash, and the Worker Loader isolate their tools run in.
- [`src/laptop/`](src/laptop): the person's own machines as computers of the workspace: the connector they run, its protocol, the Session's hub and the bots' tools.
- [`src/computer.ts`](src/computer.ts), [`skills.ts`](src/skills.ts), [`memory.ts`](src/memory.ts), [`handoff.ts`](src/handoff.ts): the workspace's computer, skills, memory and handoffs between bots.
- [`src/auth.ts`](src/auth.ts): who may call the chat API.
- [`src/session.ts`](src/session.ts): the Durable Object hosting the harness, WebSockets and alarms.
- [`src/activity.ts`](src/activity.ts): tags each live task with the conversation it works for, so the Activity sheet can tell one row per piece of work.
- [`src/session-index.ts`](src/session-index.ts): the Durable Object that remembers when the session was used, the directory of workspaces, and the erasure of the retired shared instances.
- [`src/sandboxes.ts`](src/sandboxes.ts): the sandbox Worker's entry: the Nimbus and browser classes the agent binds by `script_name`.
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
