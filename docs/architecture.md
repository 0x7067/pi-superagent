# How it works

The reference for how a workspace, its bots and their tools behave. [README](../README.md) has the overview.

## Source dependency map

Run `pnpm architecture:graph` to print the static dependency graph of the current commit as JSON. Pass a revision to
inspect earlier code, for example `pnpm architecture:graph origin/main`. The graph records local and external
imports, re-exports, inline TypeScript import types, literal dynamic imports and Exact component imports. It lists cycles both with and without
type-only edges. The browser CI selector uses the same import reader and follows the source mounts in
[`app/app.json`](../app/app.json). Runtime-computed imports, Durable Object bindings and service calls are described in
the sections below and in [Operations](operations.md).

Run `node scripts/size-guard.mjs --ownership` to locate App states, mutations, and resources in the working tree.
The JSON records the route stack declared by `routes`, each declaration's file and line, and writes or refreshes from
other files. The working-tree command uses the same check as lint and exits with an error when an operation crosses
that boundary.
Pass a Git revision, for example `origin/main`, to inspect the committed contracts and their recorded violations.

Run `node scripts/architecture-worker-state.mjs` for the Worker state inventory. It records direct pi-durable document and
task declarations, including their declared schema versions, explicit document migration hooks, recognized host storage
calls and embedded SQLite table declarations, with their source lines. The inventory resolves local and imported
string and number constants and imported string tables from the inspected revision. Computed values and names that
a nested binding could shadow are reported as source expressions.
Pass a Git revision to reproduce an earlier inventory. Computed keys and SQL stay as source expressions where
they can be read statically. Runtime binding targets and state passed through other storage adapters are covered
by the ownership descriptions below.

Run `node scripts/architecture-worker-state.mjs --check` to check the committed inventory. The script check in
CI rejects duplicate statically resolved task names and duplicate document kind and scope pairs in the same
address space. A document family has its own address space with a family key. A statically resolved schema version
must be a positive integer. The inventory reports explicit migration hooks for tasks and documents.

The app runtime accesses code under `src/` through the host-independent shared
modules (`approval-rules.ts`, `identity.ts`, `image.ts`, `protocol.ts`, `said.ts` and `teaching-policy.ts`) or `src/client/`. The shared modules stay independent of
client state and the Worker. Lint checks static imports, re-exports and literal dynamic imports, resolves Exact's
source mounts, and allows one-way TypeScript type-only references across the runtime boundary. The same graph
algorithm rejects dependency cycles among project source modules, including cycles through type-only imports. The Worker, app fixture server and Exact build launcher
have their own runtime dependencies. The workspace directory stores serialized template rows. The template store
owns decoding, and lint rejects runtime import paths from the directory to the template implementation.

The app entry point composes the shared workspace session in `app/session.ts` and the feature data sources. The workspace session owns sockets,
pending commands and page requests. It passes command and snapshot capabilities into individual data sources. Lint
restricts imports of the workspace session to the app entry point. Changing the shared session runs the full browser suite.

## Workspaces

A workspace is one `Session` Durable Object ([`src/workspaces.ts`](../src/workspaces.ts)). Its name says which kind it
is, and a name is never migrated:

- `repo:<owner/name>`: the workspace of the repository this deployment serves (`GITHUB_REPO`), through the GitHub
  connector. Production's data lives here.
- `workspace:<uuid>`: a workspace a person created, which serves no repository.
- `instance:<uuid>`: a retired shared instance's workspace. Shared instances are gone; an operator can erase what earlier versions stored of
  a selected instance (see [Retired shared instances](operations.md#retired-shared-instances)).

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
  ([`src/github/gh.ts`](../src/github/gh.ts)): `gh` runs one allowed command line with the bot's own account already
  signed in — `gh api` (any GET of GitHub's API), `gh run list`, `gh run view [--log-failed]`, `gh pr view` and
  `gh issue view` — and answers with the command, its output cut to a bounded size with the cut visible, and
  GitHub's own words and exit code when it fails. A command that would write, authenticate as another account, read
  another repository or fall outside that list is refused in plain words, and nothing is run. Nothing is polled, and
  a refusal or a rate limit is reported as one. A workspace with no repository has no `gh` tool.
  Only the workspace of the repository the deployment is built from is told that the repository is its own code:
  its tools, its extensions and its prompt are files there, and the Worker it runs in is that repository's
  deployment, at the commit `deployed_version` reports. Asked what it can do, it reads those files before calling a
  capability unavailable.
- **Memory.** The main conversation and every chat keep a memory across conversations ([`src/memory.ts`](../src/memory.ts),
  [ADR 0001](adr/0001-bots.md)): lasting rules a person gives ("from now on…"), preferences, facts about them, and
  a dated log of the work. The agent saves with `remember` on its own and says nothing about it, removes a note with
  `forget` when asked, and reads the memory in its prompt before every request. A few facts every conversation needs,
  such as a person's name and time zone, are shared across the session. Memory is a document of the conversation, so
  it survives an eviction and goes when the conversation is deleted; it never holds a password, token or card number.
- **The workspace's computer.** The session keeps one Nimbus sandbox of its own, `<session>-computer`
  ([`src/computer.ts`](../src/computer.ts), [ADR 0001](adr/0001-bots.md)): the main conversation and every chat a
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
- **Skills.** A skill is a saved way of doing a task ([`src/skills.ts`](../src/skills.ts),
  [ADR 0001](adr/0001-bots.md)): a file on the workspace's computer, `skills/<name>/SKILL.md`, that a bot saves
  with `save_skill` when a person asks it to keep how it did something, and that any bot reads and follows when a
  request matches it. The session keeps the library's index, so every bot's prompt lists each skill's name and when to
  use it without reading the computer first; `remove_skill` drops one from the list and leaves its file. A save is one
  commit of its text, its place in the library and a receipt, which holds the library to its 100 skills when bots save
  at once and which a call rerun after an eviction finds and does not repeat. The file is then written from the newest
  save, so a slower or rerun call never puts an older save over a newer one, and a skill's listed description moves on
  only to a save whose file was written: a write that fails leaves it describing what the file still holds.
- **Pages and the Library.** A bot publishes a report or dashboard it built on the workspace's computer with
  `publish_page` (one HTML file, or a directory with `index.html` and the files it links by relative paths), and a
  file it made for the person with `save_result` ([`src/pages.ts`](../src/pages.ts)). A publish copies the files into the
  session's own SQLite ([`src/pages-store.ts`](../src/pages-store.ts)), so the page outlives the computer and a shared
  link shows what the bot published; publishing again with the item's id replaces it and keeps its link. The Library
  (Library in the settings) lists every item, newest first, with the bot that made it. Opening one goes through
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
  background work and answers no approval ([ADR 0001](adr/0001-bots.md)).
- **Handoffs between bots.** The main conversation and every chat a person keeps are the workspace's bots
  ([`src/handoff.ts`](../src/handoff.ts), [ADR 0001](adr/0001-bots.md)). `bots` lists them, and `message_bot` hands
  one a self-contained request: an input to its conversation, queued behind what it is doing, admitted once under the
  sending call's request id, and headed `[from bot <name> · id <n> · hop <h>]`. The receiving bot does the work and
  messages the result back when it was asked for one. A request passes through at most three bots, and one turn hands
  work to at most three, so two bots never keep a request going between themselves; a bot's request carries no
  authority of its own.
- **The workspace's browser.** Beside the Nimbus computer, each session has one Chrome of its own, shared by its bots
  ([`src/browser.ts`](../src/browser.ts), [`src/sandbox/browser.ts`](../src/sandbox/browser.ts)): a `BrowserComputer` object
  in the sandbox Worker, named `<session>-computer`, starts a `standard-2` container ([`browser/`](../browser/)) that runs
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
  beside what the bot asks, and the settings' `Screen` opens the same page, on the open
  chat's screen, at any time. The page also restarts the browser and signs it out of everything. The container's disk is ephemeral, so every stop closes Chrome over CDP (which writes its cookies)
  and keeps the profile, without caches, in the object's SQLite storage, and every start puts it back: sign-ins last
  across the 10-minute idle stop, restarts and days. A passkey stays on the person's own device and cannot be used
  through the screen. The image links x264 (GPL) and is never published.

  **Teach a task** on the same page records a demonstration ([`src/sandbox/browser-record.ts`](../src/sandbox/browser-record.ts),
  [`src/teach.ts`](../src/teach.ts)): the person says what they will show and does it once, for up to ten minutes. The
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

  The agent's own `gh` reads do not run in a sandbox: [`src/github/gh.ts`](../src/github/gh.ts) is a read-only command
  path in the Worker that speaks GitHub's API with the bot token, so one look costs one request rather than a
  container. The computer has no token and no `gh`. Everything a workspace's Nimbus sandbox sends goes out through
  the sandbox Worker's `ComputerEgress` ([`src/sandbox/egress.ts`](../src/sandbox/egress.ts)), which asks the workspace's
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
finish, or a result is ready ([PHILOSOPHY.md](../PHILOSOPHY.md)). A scheduled instruction's run that finds nothing worth
saying calls `nothing_to_report` and ends without a word, so a check that finds nothing costs a person nothing.

### Approvals

An outward call asks the person first, as Grok Bot's Auto Review does
([approvals](https://docs.x.ai/grok-bot/approvals-security-and-privacy#review-an-action)): what `gh` writes from a
worker's `bash` (a comment, a pull request, a merge, a close, a deletion, any `gh api` that is not a read), a change to
the rules that lets more run on its own, anything an Ask first rule matches, and every tool a connector adds to the
outward list in [`src/approvals.ts`](../src/approvals.ts). A worker's push to its own branch is the work it was asked for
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
`load_extension` ([ADR 0003](adr/0003-extensions-and-laptops.md), [`src/extensions.ts`](../src/extensions.ts)). The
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
([`src/supervisor.ts`](../src/supervisor.ts)), asleep between the looks it takes and carried across an eviction by the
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
[`src/session.ts`](../src/session.ts), which nothing else depends on, and the cadence is `SUPERVISOR_INTERVAL_MS` in
[`src/supervisor.ts`](../src/supervisor.ts).

## Talking to a workspace

- **In the app.** The main conversation is `/chat/1` of the workspace; `New chat` starts a chat of the person's own,
  which runs the same main agent on the same computer. Anyone who can open the workspace can ask its bots for work.
- **From a schedule.** A bot that is asked to do something later or again schedules an instruction, which reaches
  it at its deadline (see [The session](#the-session)).
- **From another bot.** `message_bot` hands a request to another bot of the workspace (see the pieces above).
- **From an outside service.** An event trigger's URL starts a bot's work when something outside calls it (see
  [Event triggers](integrations.md#event-triggers)).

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
direction can be tried without disturbing the chat it came from ([`src/fork.ts`](../src/fork.ts)). It is listed under
`Forks` in the sidebar and named by its first request, so a person can open it again after leaving it.

The fork opens a field for what to do differently, in the place the composer sits, with `Cancel` beside the primary
action; the primary action stays disabled until the direction has words, so a fork with no direction starts nothing.
The direction is the fork's first message. A message a fork cannot take — a tool result shown alone, a tool call with
no words of its own, a line the host wrote — reveals its time and offers no fork, and a fork the server refuses says
why in the app's own error line. The same request repeated finds the fork it made instead of making a second one.

### Sessions from before the coding agent left

Before opening the harness, the workspace removes retired coding conversations with pi-durable’s owned-tree removal.
It then purges the retired task kinds and the session work-item document with its revisions. A completion marker makes
the cleanup resumable. If a current fork reads a retired source, the workspace keeps that source closed and retries
on its next open. Current bots, their memory and their conversations keep their IDs.

## Workspace settings

A workspace keeps two settings in its own storage ([`src/settings.ts`](../src/settings.ts)), written through the API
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
that moment. The check itself is one place — `models()` in [`src/model-spend.ts`](../src/model-spend.ts), which wraps
the `Models` every conversation of the session runs on, so no caller has to know about any of it. What it
distinguishes from a real model error is in `providerRefusalOf`: a context that does not fit, a request the model
rejected or an aborted turn is the work's to answer, and is reported as the failure it is.

### The session

The app serves the repository's workspace under `/repo`, its main bot at `/repo/chat/1` (the app also accepts the older
`/chat/<id>` and `/sessions/repo`, with an optional `?conversation=<id>`, and lands on the matching `/repo/chat/<id>`). `GET /api/sessions` lists that one session and nothing
else, and any other session id answers 404. Rows the session index kept of earlier chats stay stored and are not
listed.

A person also makes workspaces of their own, which serve no repository (ADR 0001, [`src/workspaces.ts`](../src/workspaces.ts),
[`src/workspace-routes.ts`](../src/workspace-routes.ts)). `POST /api/workspaces` makes one (`{name?, id?}`; a client that
sends its own `id` can repeat the request safely), `GET /api/workspaces` lists the signed-in person's, and
`/api/workspaces/<id>/` answers the calls the repository's workspace answers under `/api/`: `sessions`, the
socket at `sessions/repo`, `identity`, `config` and `triggers`. Each one is the `Session` named `workspace:<id>`; the
directory (`SessionIndex` `workspace-directory`) records whose it is, and another person's answers 404. Its settings are
its own, kept in its storage: `maxDailySpend` and `record` (the mute), and nothing else; its triggers' URLs carry
`?workspace=<id>`. It gets no GitHub client, and its prompt does not call any repository its own code: only the
workspace of the repository the deployment is built from says that. The app opens one at `/ws/<id>/chat/1` and lists
the person's workspaces, the repository's among them, in the workspace switcher (the workspace's name at the head of `All`).

`/` puts the person's own bots first, as Grok Bot's first launch does
([get started](https://docs.x.ai/grok-bot/get-started#3-meet-your-first-bot)): the app opens the workspace they had
open last, else their newest, else makes their first one and opens its main bot, which greets them with what it can do
and a few first tasks to send. Coming back to `/` afterwards lists their workspaces.

A session holds the main conversation and the chats a person starts of their own, each with its transcript, and an
Activity & schedules sheet; subagents and history search
run in conversations their tasks own, reached from Activity & schedules. A chat is made by the `conversation.create`
command the app's `New chat` control sends ([`src/person-chat.ts`](../src/person-chat.ts)): an ownerless conversation,
which no task reports to, marked by a document of its own so the session lists, opens, prompts and searches it. It
runs the same main agent as the main conversation, on the same computer, and its first prompt names it as the main
chat names the session (`app.name-chat`). Chats an earlier version let a person start or fork carry no such document: they are deleted, with
what they own, when the session starts (pi-durable's `removeConversationsBeforeOpen`, called from
[`src/session.ts`](../src/session.ts)), unfinished tasks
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

## Layout

- [`src/index.ts`](../src/index.ts): the Worker's routes: sessions, identity, tokens, triggers, email and the socket.
- [`src/devices.ts`](../src/devices.ts), [`device-routes.ts`](../src/device-routes.ts): the device directory every device token is checked against, and the routes that list and revoke a person's devices.
- [`src/workspaces.ts`](../src/workspaces.ts), [`workspace-routes.ts`](../src/workspace-routes.ts): the kinds of workspace and their names, and the routes of a workspace a person creates.
- [`src/settings.ts`](../src/settings.ts): a workspace's settings, the spend ceiling and the mute.
- [`src/chat.ts`](../src/chat.ts): models, extensions and the default agent.
- [`src/subagents.ts`](../src/subagents.ts): subagent records, the run and report tasks, and the `subagent_*` tools.
- [`src/sandbox/`](../src/sandbox): the sandbox port, the pi-durable execution environment over it, and the Nimbus client.
- [`src/github/`](../src/github): the GitHub connector: the REST client and the `gh` path.
- [`src/github/gh.ts`](../src/github/gh.ts): the one read-only `gh` path: the command allowlist and its refusals, the bounded answers, and the `gh` tool.
- [`src/prompt-identity.ts`](../src/prompt-identity.ts): who sent each message, as the Worker verified them, and who a turn answers.
- [`src/fork.ts`](../src/fork.ts): a fork the app asks for, from a message into a conversation of its own.
- [`src/retired-work.ts`](../src/retired-work.ts): what a session does with the work items an earlier version left.
- [`src/email.ts`](../src/email.ts), [`email-route.ts`](../src/email-route.ts): the workspace's email address: the Worker's `email()` route, a message's delivery to its bot, and `send_email`.
- [`src/schedule.ts`](../src/schedule.ts), [`tools.ts`](../src/tools.ts): scheduled instructions, the `schedule` tool and the `deployed_version` tool, which reports the commit the deployed Worker runs.
- [`src/model-spend.ts`](../src/model-spend.ts): the one place every model call passes: what the day has cost, whether a provider refused, and whether the session may spend now.
- [`src/supervisor.ts`](../src/supervisor.ts): the session's one durable supervisor task: the looks it takes in code and the conditions it records.
- [`src/search.ts`](../src/search.ts): the `search_conversations` and `search_history` tools.
- [`src/triggers.ts`](../src/triggers.ts), [`trigger-routes.ts`](../src/trigger-routes.ts): event triggers: the bot's document of them, the `*_trigger` tools, the call that submits an event, and the routes a sender and a person use.
- [`src/slack.ts`](../src/slack.ts): a bot in Slack: the Slack app's signing secret and answering bot, the signature check, a Slack thread's conversation, and the hook that posts its answers.
- [`src/fetch.ts`](../src/fetch.ts): the `fetch_url` tool: one public URL over HTTPS, read as data, never acted on.
- [`src/guard.ts`](../src/guard.ts): the command denylist.
- [`src/extensions.ts`](../src/extensions.ts): extensions a bot writes: `load_extension`, the approved code pinned to its hash, and the Worker Loader isolate their tools run in.
- [`src/laptop/`](../src/laptop): the person's own machines as computers of the workspace: the connector they run, its protocol, the Session's hub and the bots' tools.
- [`src/computer.ts`](../src/computer.ts), [`skills.ts`](../src/skills.ts), [`memory.ts`](../src/memory.ts), [`handoff.ts`](../src/handoff.ts): the workspace's computer, skills, memory and handoffs between bots.
- [`src/auth.ts`](../src/auth.ts): who may call the chat API.
- [`src/session.ts`](../src/session.ts): the Durable Object hosting the harness, WebSockets and alarms.
- [`src/session/`](../src/session): the Session's features, one module each: the app's commands of chats, schedules, the Library, drafts, approvals and prompts, and the settings, triggers, email and computer calls. [`host.ts`](../src/session/host.ts) is what they reach of the Session, and only `session.ts` imports them.
- [`src/activity.ts`](../src/activity.ts): tags each live task with the conversation it works for, so the Activity sheet can tell one row per piece of work.
- [`src/session-index.ts`](../src/session-index.ts): the Durable Object that remembers when the session was used, the directory of workspaces, and the erasure of the retired shared instances.
- [`src/sandboxes.ts`](../src/sandboxes.ts): the sandbox Worker's entry: the Nimbus and browser classes the agent binds by `script_name`.
- [`src/sandbox/browser.ts`](../src/sandbox/browser.ts), [`browser-core.ts`](../src/sandbox/browser-core.ts): the workspace's browser Durable Object and its logic. [`browser/Dockerfile`](../browser/Dockerfile) is its image; [`src/browser.ts`](../src/browser.ts) holds the bots' tools and the take-over page.
- [`src/protocol.ts`](../src/protocol.ts): the commands, summaries and limits the Worker and the app share.
- [`src/approval-protocol.ts`](../src/approval-protocol.ts): approval cards, answers and the transcript record of a decision.
- [`src/client/`](../src/client): the session reducer, transcript and activity logic the app reuses; no Node, no DOM.
- [`app/app.contract`](../app/app.contract): the web app's root: its routes, the gates before a workspace opens, the stack of screens, and the state several screens share, which it `provide`s.
- [`app/screens/`](../app/screens): one file per screen, a component the root shows, with the state, derives, actions and tasks only that screen uses: the home list, the chat (whose regions are the composer, the approval card, the details panel and the computer), Activity, the Library, the settings screens and the dialogs. [`shapes.contract`](../app/screens/shapes.contract) holds the shapes and fns several files need, [`parts.contract`](../app/screens/parts.contract) the leaf components.
- [`app/app.ts`](../app/app.ts) registers grants and composes the sources. [`app/session.ts`](../app/session.ts) owns the workspace sockets, pending commands and page requests. Each [`app/data/`](../app/data) module owns one feature's sources.
- [`app/server/`](../app/server): the fixed backend the app's tests and pictures run against, one `features/<feature>.ts` per feature.
- [`src/identity.ts`](../src/identity.ts), [`request-ids.ts`](../src/request-ids.ts), [`serial.ts`](../src/serial.ts): a person's name, the host's request ids and a per-key queue.
- [`vite.config.ts`](../vite.config.ts): builds the agent Worker with the web app. [`vite.sandboxes.config.ts`](../vite.sandboxes.config.ts): builds the sandbox Worker with Nimbus's runtime assets and keeps Nimbus's startup.
- [`docs/PLUGINS.md`](PLUGINS.md): the plan for plugins, in three seams, and what would be refused.
