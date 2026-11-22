# Grok Bot parity: what pi-superagent has, and what pi-durable and Nimbus give it

Research date: 2026-11-20. The owner asked to pivot pi-superagent toward xAI's Grok Bot: permanent, named bots that live
in the cloud, each with a computer of its own, built on the best of pi-durable and Nimbus. This document records, row
by row, what Grok Bot does (with its source), what this repository has at `main` `dc86b70`, which pi-durable or Nimbus
mechanism provides the rest, and the gap. [ADR 0001](../adr/0001-bots.md) decides the design built on it.

Versions: `@earendil-works/pi-durable` 1.5.2 with `patches/` (1.6.0 was published on the research date),
`@nimbus-sh/core` 0.28.0, `worker` 0.26.0, `sdk` 0.22.0 (npm `latest`, upstream `AshishKumar4/Nimbus@60f1c95`, the same
as the fork `0x7067/Nimbus`), `@cloudflare/computer` 0.11.1 (0.11.4 latest). Grok Bot's docs are at
`https://docs.x.ai/grok-bot/` (abbreviated `GB:` below; each page has a `.md` variant). Anything marked **UNVERIFIED**
has no primary source behind it or was not run.

## Where parity stands (2026-11-21)

Every in-scope row is built, merged and deployed to production at `https://pi-superagent.pedroguimaraes.workers.dev`.
The owner cut four rows from scope (live voice chat, phone calls, meetings, X) and parked email until a domain is set.
**Prod** in the Evidence column means the row was exercised on production on 2026-11-21 with the real model, in a
throwaway workspace (`8202d192…`), through the app in a browser: what was asked and what came back is noted.
**Tests** names the suite that covers it where production was not exercised.

Status: **Done** (built, merged, deployed), **Off** (built and deployed, switched off by the owner's choice), **Out of
scope** (the owner's decision, with the reason).

## Parity matrix

### Bot identity and lifecycle

| Grok Bot                                                                                  | Source                                      | pi-superagent                                                                                             | Evidence                                                                                                                                         | Status |
| ----------------------------------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| A Bot: a durable teammate with a name, a job, its own conversation and context that grows | GB:bots                                     | Bots are ownerless conversations with a name and picture (`src/person-chat.ts`), each with its own memory | #213 (`760d811`); Prod: made "Scout", which kept its own chat, memory and log                                                                    | Done   |
| Create a Bot by name and picture; a first Bot after onboarding                            | GB:bots#create-a-bot                        | New bot in the sidebar; every workspace starts with Main                                                  | #213; Prod: "New bot" → Scout; a new workspace opened on Main                                                                                    | Done   |
| The job is given in chat and remembered                                                   | GB:bots#edit-a-bot                          | `remember` / `forget` into the bot's memory, rendered into its prompt (`src/memory.ts`)                   | #213 (`a89c368`); Prod: "remember my favorite color is teal" saved a preference note                                                             | Done   |
| Primary Bot: main contact, coordinates the others                                         | GB:bots#your-primary-bot                    | Main is the workspace's primary bot and hands work to the others                                          | #213; Prod: Main handed Scout a job and relayed Scout's reply                                                                                    | Done   |
| Bots can create focused Bots                                                              | GB:bots#create-a-bot                        | A bot makes a named, focused bot of its own (`src/person-chat.ts`)                                        | #213 (`760d811`); Tests: `test/person-chat.test.ts`                                                                                              | Done   |
| Rename, pin, sections, hide; delete erases profile, chats, memory, routines               | GB:bots#organize-your-roster, #delete-a-bot | Manage menu: Rename, Picture, Share as template, Pin, Hide, Delete                                        | #213; Prod: the menu on Scout; Tests: `test/person-chat.test.ts`                                                                                 | Done   |
| Share a Bot as a template (identity, skills, routines; never computer, logins, history)   | GB:bots#share-a-bot                         | `share_template` and Import a bot (`src/templates.ts`)                                                    | #213 (`fde7a85`, `be7fdc0`); Prod: Scout shared as `t_bvkvgw6lbp` (name, skill, routine; no memory, files or logins) and imported as a new Scout | Done   |

### The computer

| Grok Bot                                                         | Source                                                               | pi-superagent                                                                                               | Evidence                                                                                                                                                                       | Status |
| ---------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| A persistent cloud computer with browser, command line and files | GB:computer-and-apps                                                 | One Nimbus computer per workspace, kept by the Session (`src/computer.ts`)                                  | #213 (`bbfcfdd`); Prod: Main ran `uname -a` (`Linux nimbus 6.0.0-nimbus`) and wrote a file Scout read later                                                                    | Done   |
| One computer shared by all Bots; one screen per Bot              | GB:computer-and-apps#one-computer-shared-by-all-your-bots            | Every bot of a workspace shares its computer and browser profile; each bot browses in a window of its own   | #213; #221; Prod: Scout read the file Main wrote; Main opened `/checkboxes` while Scout, on its own window, stayed on example.com and named the other tabs "not mine to touch" | Done   |
| Shared filesystem                                                | GB:files-and-results#shared-computer-files                           | Nimbus's disk in the Session's SQLite, under `/home/user`                                                   | Prod: as above                                                                                                                                                                 | Done   |
| Terminal / root                                                  | GB:teams-and-enterprises#allow-sudo-on-bot-computers                 | Nimbus shell; `sudo` is refused by the guard, as Grok's default is                                          | Prod: `uname`, `echo`, `cat`; the guard refused `sudo`                                                                                                                         | Done   |
| Browser whose sessions persist; sign in once for every Bot       | GB:computer-and-apps#sign-in-once                                    | A Voxl Chrome container per workspace (`src/browser.ts`); its profile is saved on stop and every 5 minutes  | #213 (`3a2f7ea`); Prod: signed in to the-internet.herokuapp.com, still signed in after Restart browser and after the 10-minute idle stop relaunched Chrome                     | Done   |
| Watch the computer; take over for SSO, passkeys, CAPTCHAs        | GB:computer-and-apps#watch-computer-work                             | The take-over page `/api/workspaces/<id>/computer/` with the live screen                                    | #213; Prod: the page showed the signed-in Secure Area live                                                                                                                     | Done   |
| Teach a task by demonstration                                    | GB:skills-routines-and-automations#teach-a-workflow-by-demonstration | Teach a task on the take-over page records clicks, changes and pages for up to ten minutes (`src/teach.ts`) | #213 (`37627fc`); Tests: `test/browser.test.ts`                                                                                                                                | Done   |
| Disk, update, recover, reset                                     | GB:computer-and-apps#update-recover-or-reset-the-computer            | Settings → Computer: disk meter, Recover, Reset; a low-disk notice from the bot                             | #217                                                                                                                                                                           | Done   |

### Connectors, tools, email

| Grok Bot                                                   | Source                                               | pi-superagent                                                                                                            | Evidence                                                                                                                  | Status                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Connected apps for every Bot; tokens held off the computer | GB:computer-and-apps#connect-an-app                  | Connectors sealed with `SECRETS_KEY`, signed onto requests on the way out (`src/connectors.ts`, `src/sandbox/egress.ts`) | #213 (`dc38f97`); Tests: `test/connectors.test.ts`, `test/egress.test.ts`                                                 | Done                                                                          |
| Custom MCP by URL or command                               | GB:computer-and-apps#connect-an-app                  | MCP by URL from the Worker; by command on the computer behind a bridge (`src/mcp.ts`, `src/mcp-bridge.mjs`)              | #213 (`68ad826`); Prod: added DeepWiki by URL (3 tools); Scout called `mcp__deepwiki__ask_wiki_question` after Allow once | Done                                                                          |
| Delegate coding to agents on separate computers            | GB:files-and-results#results-from-cloud-agents       | Subagents, each with a sandbox of its own (`src/subagents.ts`)                                                           | Tests: `test/subagents.test.ts`                                                                                           | Done                                                                          |
| A permanent email address shared by the Bots               | GB:computer-and-apps#give-your-bots-an-email-address | One address per workspace, `+tag` aliases, `send_email` behind a card (`src/email.ts`)                                   | #213 (`3fe2568`); Tests: `test/email.test.ts`                                                                             | Off: the owner chose "skip email for now"; it needs a domain on Email Routing |

### Skills, routines, triggers

| Grok Bot                                                                                        | Source                                                        | pi-superagent                                                                                                               | Evidence                                                                                                                                                                | Status |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Skills: saved from a task, rerun by name, one library for all Bots                              | GB:skills-routines-and-automations#save-a-skill               | Files under `skills/` on the computer, listed in every bot's prompt (`src/skills.ts`)                                       | #213 (`bfc170c`); Prod: Scout saved `parity-greeting` and listed it                                                                                                     | Done   |
| Routines: a schedule such as "every weekday at 8:00 AM", ≥5 minutes apart, ≤50 per Bot          | GB:skills-routines-and-automations#create-a-routine           | `schedule` with IANA time zone and days of the week (`src/schedule.ts`)                                                     | #213; #218; Prod: Scout set a good-morning routine at 08:00 Lisbon                                                                                                      | Done   |
| Event triggers: webhook with a bearer key (and Slack, GitHub, Linear, Sentry, PagerDuty, email) | GB:skills-routines-and-automations#trigger-work-from-an-event | Per-bot webhook triggers, key stored hashed (`src/triggers.ts`); GitHub and others call it with `?key=`; Slack through #214 | #213 (`b1bd4a5`); #219; Prod: the new trigger's key showed on its card; a POST with that key answered 200 and Scout replied with the payload's note, `mango-trigger-ok` | Done   |
| Run history, pause and resume                                                                   | GB:skills-routines-and-automations#manage-routines            | Activity & schedules: pause, resume, cancel, recent runs                                                                    | #213; Tests: `test/schedule.test.ts`                                                                                                                                    | Done   |

### Collaboration and memory

| Grok Bot                                                                    | Source                                           | pi-superagent                                                             | Evidence                                                                                                                     | Status |
| --------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------ |
| A Bot sends another Bot an asynchronous message and gets a reply later      | GB:chat-and-collaboration#let-bots-hand-work-off | `hand_off` to another bot's conversation, exactly once (`src/handoff.ts`) | #213 (`259e736`); Prod: Main handed Scout a file job; Scout wrote it and reported back                                       | Done   |
| Group chats of 2–6 Bots                                                     | GB:chat-and-collaboration#start-a-group-chat     | New group chat; each bot answers in its own name (`src/group.ts`)         | #213 (`3ce5287`, `d854f76`); Prod: "Duo" with Main and Scout, each answered in its own name                                  | Done   |
| Memory: rules, preferences, facts, a dated log; per Bot, a few facts shared | GB:bots#what-a-bot-remembers                     | Per-bot memory plus shared facts (`src/memory.ts`)                        | #213; Prod: Main kept the preference; Scout's log recorded its page and routine; Scout did not see Main's private preference | Done   |
| Search across chats                                                         | GB:chat-and-collaboration#find-prior-work        | Session-wide search (`src/search.ts`)                                     | Prod: "pineapple" found both of Scout's messages                                                                             | Done   |

### Approvals and security

| Grok Bot                                                            | Source                                                     | pi-superagent                                                                             | Evidence                                                                                                                                                                 | Status |
| ------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| Auto Review: an approval card with Allow once / Always allow / Deny | GB:approvals-security-and-privacy#review-an-action         | `beforeTool` gate that parks the call (`src/approvals.ts`)                                | #213 (`390dd13`); #216, #219; Prod: an MCP call parked on a card and Allow once ran it; under an Ask first rule on `bash`, a delete parked on a card and ran after Allow | Done   |
| Ask first / Allow automatically rules                               | GB:approvals-security-and-privacy#configure-auto-review    | `approval_rules` and Always allow                                                         | #213; #216; Prod: an Ask first rule saved from chat parked every later `bash` call on a card                                                                             | Done   |
| Outgoing messages are drafts; email from routines always waits      | GB:chat-and-collaboration#review-a-draft-before-it-is-sent | A message tool's card is an editable draft; background messages always wait               | #213 (`66636b9`); Tests: `test/approvals.test.ts`                                                                                                                        | Done   |
| Background approvals expire after 30 minutes                        | GB:approvals-security-and-privacy#if-you-dont-answer       | A gate's `until`                                                                          | Tests: `test/approvals.test.ts`                                                                                                                                          | Done   |
| Logins filled from Vault without the Bot seeing them; Secure Forms  | GB:vault#how-a-bot-uses-vault                              | `use_login` fills over DevTools in the bot's tab; `request_secret` parks on a Secure Form | #213 (`19b8321`, `7aa4407`); Prod: a vault login signed Scout in to the-internet.herokuapp.com; the password appears nowhere in the chat                                 | Done   |
| Spend: a weekly usage pool                                          | GB:../x-subscription/usage-limits                          | Weekly pool per workspace (`src/model-spend.ts`)                                          | Tests: `test/model-spend.test.ts`                                                                                                                                        | Done   |

### Surfaces and results

| Grok Bot                                               | Source                                                                 | pi-superagent                                                                                              | Evidence                                                                                                                                                         | Status                                         |
| ------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Desktop and phone apps; one Bot list                   | GB:faq#which-platforms-are-supported                                   | The Exact app (web, macOS, iOS) with the bots in the sidebar                                               | Prod: the web app                                                                                                                                                | Done                                           |
| Slack: mention or DM a Bot                             | GB:create-a-team-bot#add-it-to-slack                                   | A workspace's own Slack app; one conversation per thread; the answer posted to the thread (`src/slack.ts`) | #214; Tests: `test/slack.test.ts` (Slack's own signing example as the oracle); not yet run against a live Slack app (the owner skipped that check on 2026-11-21) | Done                                           |
| Voice notes                                            | GB:chat-and-collaboration                                              | Workers AI Whisper transcribes a recorded note (`src/voice.ts`)                                            | #213 (`dcd13e9`); Prod: a spoken note "reply with the single word pineapple" was transcribed and answered "pineapple"                                            | Done                                           |
| Live voice chat, phone calls, meetings, X              | GB:chat-and-collaboration#start-a-voice-chat, GB:meetings, GB:tag-on-x | —                                                                                                          | —                                                                                                                                                                | Out of scope: the owner cut them on 2026-11-20 |
| Pages: Bot-built pages shareable by link               | GB:files-and-results#pages                                             | `publish_page` into the Session's SQLite; private, or shared by a revocable link (`src/pages.ts`)          | #213 (`49a28a9`); Prod: Scout published "Parity check"; its shared link served it signed out; Stop sharing made the link 404                                     | Done                                           |
| Library of what a Bot made                             | GB:files-and-results#find-a-page-later                                 | The app's Library                                                                                          | #213 (`0ba3235`); Prod: the Library listed the page                                                                                                              | Done                                           |
| Notifications; "Needs you" first                       | GB:settings-and-notifications#control-notifications                    | "Needs you" leads the sidebar                                                                              | #213 (`f23116c`); Tests: `app/approvals.test.contract`                                                                                                           | Done                                           |
| Delete what you made: a workspace and everything in it | GB:faq                                                                 | Delete workspace in Workspace settings (`DELETE /api/workspaces/<id>`)                                     | #220                                                                                                                                                             | Done                                           |

### Bugs the production checks found, fixed

- A new bot's chat showed its whole system prompt: #215.
- An Ask first rule refused a call made inside a code-mode script, with no card: #216.
- A trigger made from a script never showed its key: #219.
- A routine could not run on chosen days only, so "every weekday" ran daily with a weekend guard: #218.
- A test workspace could not be deleted: #220.

## What the research found (2026-11-20)

- **The engine already fits.** A `Session` Durable Object holds one pi-durable `Harness`, and every piece a permanent bot
  needs to survive is generic and tested: checkpointed tasks, request-id dedupe, the alarm heartbeat, schedules,
  subagents, the sandbox port, auth and the Exact app shell (`test/eviction.test.ts`, `test/recovery.test.ts`).
- **The product is repository-bound.** The session's name is its repository (`src/github/webhook.ts:202-211`), its
  settings are the repository's `.pi/superagent.yml`, and its prompt says the repository is its own code
  (`src/chat.ts:277-286`). Nineteen places assume one session per repository; they are listed in
  [the map](#where-one-session--one-repository-is-assumed).
- **Grok Bot's own model is "one computer per person, many bots on it".** Its docs say four times that an account's
  Bots share one persistent Firecracker microVM, each Bot with its own screen, and that separate Bots are not a
  security boundary (GB:computer-and-apps#one-computer-shared-by-all-your-bots, GB:faq#do-my-bots-share-one-computer,
  GB:teams-and-enterprises#how-users-are-isolated). The marketing page says "Every Bot has its own computer"
  (`https://x.ai/bot`); the launch post says both ("Bots have their own computer" and "Bots share a computer of their
  own", `https://x.ai/news/introducing-grok-bot`). Only a Team Bot in a shared chat uses a computer of its own
  (GB:team-bots#whose-computer-and-usage).
- **No single sandbox here is that computer yet.** Nimbus is the best persistent home (10 GB SQLite disk, about 0.7 s
  to a shell, $0 idle, session and per-port preview URLs) but can never run a browser. The Linux container has a real
  toolchain and headless Chromium but keeps only `/workspace` across its 10-minute idle stop, so browser logins die.
  Cloudflare's Agents SDK `Browser` (Browser Run) gives a remote Chromium with `liveView()` for a person to log in, and
  keeps logins only while its session lives (default 10 minutes idle).
- **Every sandbox today is per task and destroyed at the end; the main conversation has none.** A bot's computer is a
  lifecycle change (who owns the sandbox), not a new backend.
- **Memory is the one Grok Bot capability with no mechanism here or in pi-durable.** The owner's `durable-bot`
  (Supermemory recall in `beforeRequest`, cached with `memo`) and `pi-nimbus` (`journal.md`, `instructions.md` in the
  sandbox) are the two patterns to start from.
- **pi-durable 1.6.0 brings the durable approval.** A `beforeTool` hook may park a call on a signal without holding an
  invocation (gates), which is what "ask before an outward action" needs on a Durable Object. A 1.6.0 database cannot be
  opened by 1.5.2, so the upgrade has no rollback.

## What pi-durable gives that is unused today

From the installed package's `dist/` and README (1.5.2), and the 1.6.0 tarball:

- `api.memo`: a decision made in a hook that reruns after a crash is made once. The memory recall needs it.
- `section()` over the env (already used for the prompt): skills, memory and persona as files or docs.
- `Conversation.reset(note)` and `control.handoff`: a permanent bot's long conversation can start a clean context from
  a handoff note without losing history. Compaction runs on the default policy today.
- `modelTools`, `deferred` and `createToolSearchExtension`: a bot with many connectors offers the model only the tools
  it searched for.
- `afterTool`, `afterRun`, `onYield`: memory written after a turn; "save this as a skill" after a task.
- `readOnly` Harness: a viewer that recovers and writes nothing.
- 1.6.0: signals, gates (`beforeTool` → park), tools that park, `SubmissionDraft.notify` (which replaces the patch's
  `waitForSubmissionCheckpoint`), `onAbort: "keep"`. Breaking: `runEndTask` → `hookTask`, `Extension.namespace`, and a
  1.6.0 database cannot be reopened by 1.5.2.

## What Nimbus gives that is unused today

From the Nimbus README, `packages/sdk/README.md` and `docs/sandbox-sdk.md` at `60f1c95`:

- Session URLs and named terminals (`sessionAttachUrl`, `/ws?terminal=<name>`): a person can open the bot's computer
  and take over. Needs a Nimbus router on the sandbox Worker, whose `fetch` returns 404 today (`src/sandboxes.ts:10-13`).
- Per-port preview URLs that outlive the process, and `apps.expose(port, {visibility: 'public'})` with rotatable
  capability links: a bot's pages. Public links need the `NIMBUS_PUBLIC_DIRECTORY` binding.
- The egress Fetcher (`workspaceEgress()`, `egressFor()`): secrets added on the way out, never stored where
  passwordless `sudo` reaches them.
- Named shells (`shellId`) that keep cwd and env, `startProcess(..., {restart: 'on-failure'})`, `runner()`,
  `execStream`, and `files.list/rename/delete`.
- `NimbusWorkspace.create({sql: ctx.storage.sql})`: the filesystem and shell inside another Durable Object.

What Nimbus does not give: a browser (puppeteer and playwright are refused at install), a desktop or computer use
(`robotjs` refused), native Linux programs, Docker or apt, and a secret store.

## Where "one session = one repository" is assumed

The list as the research found it, each place with what it became on `feat/workspaces` (ADR 0001, steps 10 and 12):
**generic** where every workspace now does the same, **connector** where it stays the GitHub connector's, and
**removed** where it existed only for work items.

1. `src/github/webhook.ts:202-211`: `REPO_SESSION_PREFIX`, `REPO_SESSION_ID = "repo"`, `repoSessionName`.
   **Generic**: moved to `src/workspaces.ts`, which names the three kinds (`repo:`, `instance:`, `workspace:`).
2. `src/index.ts:56`: the webhook routes by `repoSessionName(event.repo)`. **Removed**: the webhook fed only work items;
   a repository's webhook can start a bot's work through an event trigger.
3. `src/index.ts:87`: Slack routes to `repoSessionName(env.GITHUB_REPO)`. **Removed** with Slack, which fed only work
   items.
4. `src/index.ts:113-139`: `/api/sessions` returns `[]` without `GITHUB_REPO` and lists only `"repo"`. **Connector**:
   it lists the served repository's workspace; a person's own workspaces are listed at `GET /api/workspaces`.
5. `src/index.ts:173, 218-222`: config and the socket answer only for `"repo"`; no route creates a session.
   **Generic**: `POST /api/workspaces` creates one, and `/api/workspaces/<id>/` answers config, the socket, sessions,
   identity and triggers (`src/workspace-routes.ts`).
6. `src/instances.ts:252-292`: an instance's chat opens only after its GitHub setup. **Connector**: an instance is
   defined by its GitHub App; a workspace without a repository is the generic path.
7. `src/session-index.ts:152-166, 274-281`: one repository per instance. **Connector**, kept; workspaces have a
   directory of their own (`SessionIndex` `workspace-directory`) with no repository.
8. `src/session.ts:324-326, 344-345`: the session's repository; an instance without GitHub setup throws.
   **Generic**: a workspace's repository is empty, and it opens without one; the instance rule stays the connector's.
9. `src/session.ts:784-795`: a session named for another repository gets no GitHub client. **Connector**: only a
   workspace that serves a repository gets one.
10. `src/session.ts:438-441, 1510`: the session title is stored under `"repo"`. **Generic**: a workspace keeps its
    title in its directory; the repository's rows keep `"repo"`, which stored rows and socket paths carry.
11. `src/session.ts:956-958, 983-985, 1009-1011`: events refused when the file's `repo` is another. **Removed** with
    the webhook, Slack and the repository's file.
12. `src/session.ts:1261-1262`, `src/workitems.ts:2708, 8243`: fork and work-item tools need GitHub. **Generic**: a fork
    from the app is a conversation of its own in every workspace (`src/fork.ts`); the work-item tools are **removed**.
13. `src/chat.ts:277-286`: "The repository this session serves … is your own code". **Connector**: said only in the
    workspace of the repository the deployment is built from (`servesOwnCode`).
14. `src/chat.ts:337-363, 380-405`: repository tools and `GH_TOKEN`/`GH_REPO` only with GitHub. **Connector**: the
    read-only `gh` tool is offered only with the connector; `GH_TOKEN` in a sandbox's environment is **removed**.
15. `src/sandbox/linux.ts:69-90`, `wrangler.sandboxes.jsonc` `GITHUB_REPO`: container git signs one repository.
    **Connector**, kept: git transport adds the token on the way out.
16. `src/github/config.ts:20-74`: spend ceiling, mute, sandbox kind, concurrency and the Slack map live in the
    repository's file. **Generic**: the spend ceiling and the mute are the workspace's settings (`src/settings.ts`);
    the rest is **removed** with the file.
17. `wrangler.jsonc` `GITHUB_REPO`, `GITHUB_BOT_LOGIN`. **Connector**: `GITHUB_REPO` stays, empty for a deployment
    that serves no repository; `GITHUB_BOT_LOGIN` is **removed**.
18. PRODUCT.md "Every chat works in a repository … a chat with no repository does not exist"; README "there is no call
    that creates a session". **Generic**: both describe workspaces without a repository.
19. `app/app.contract:1336-1337`: the "No repository configured" gate and the `owner/repo` sidebar header.
    **Generic**: the gate is `Your workspaces` with `New workspace`, and the header names the open workspace.

The engine already ran without GitHub: `createAgent` drops the repository tools when there is none.

## Not documented by Grok Bot

The computer's hardware, OS and region; the maximum number of Bots; memory size limits; concrete weekly usage per plan;
a public API to drive Bots other than routine webhooks. `https://grok.com/help/grok-bot/plans` redirected to the home
page and could not be read.
