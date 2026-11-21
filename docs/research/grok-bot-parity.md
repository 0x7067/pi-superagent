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

## Bottom line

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

## Parity matrix

Status: **Has** (works for a bot as is), **Part** (exists, bound to a repository or a task), **Gap** (nothing yet).

### Bot identity and lifecycle

| Grok Bot                                                                                                                           | Source                                                     | pi-superagent today                                                                                                                       | Built from                                                                                                              | Status      |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------- |
| A Bot is "a durable AI teammate with a name, a job, its own conversation, and working context that develops over time"             | GB:bots                                                    | One permanent main conversation per repository, titled by the model (`src/session-title.ts`). No bot entity, name, picture or persona     | pi-durable ownerless conversation + a `defineDoc` marker, the shape `PersonChat` already uses (`src/person-chat.ts:41`) | Gap         |
| Create a Bot by name and picture; a first Bot named Grok Bot after onboarding                                                      | GB:bots#create-a-bot, GB:get-started#3-meet-your-first-bot | Person chats are created from the app and named by the agent (`src/person-chat.ts:117`)                                                   | Same                                                                                                                    | Part        |
| The job is given in chat ("give the Bot its job, sources, and approval boundaries, and ask it to remember them"); no settings page | GB:bots#edit-a-bot                                         | —                                                                                                                                         | Memory (below) holds the lasting rules; a `section()` renders them (pi-durable, re-rendered per request)                | Gap         |
| Primary Bot: main point of contact, checks in on its own, coordinates the other Bots                                               | GB:bots#your-primary-bot                                   | The main conversation (`ROOT_CONVERSATION_ID`) routes, relays and follows work; changes nothing (AGENTS.md)                               | Root conversation = primary bot                                                                                         | Part        |
| Bots can create focused Bots                                                                                                       | GB:bots#create-a-bot                                       | `subagent_spawn` creates task-owned children that end (`src/subagents.ts:628`)                                                            | Ownerless conversation instead of task-owned                                                                            | Gap         |
| Rename, pin, sections, hide; delete erases profile, conversations, memory, routines                                                | GB:bots#organize-your-roster, GB:bots#delete-a-bot         | Rename, pin, archive, delete for person chats (`src/session.ts:1415-1490`); deletion before open (`removeConversationsBeforeOpen`, patch) | Same, on bots                                                                                                           | Part        |
| Share a Bot as a template (identity, skills, routines; never computer, logins, history)                                            | GB:bots#share-a-bot                                        | —                                                                                                                                         | —                                                                                                                       | Gap (later) |

### The computer

| Grok Bot                                                                                                                               | Source                                                               | pi-superagent today                                                                                                                                                                                         | Built from                                                                                                                                                                                                   | Status        |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| "a persistent cloud computer with a browser, command line, and filesystem"; files, sign-ins and browser sessions persist between tasks | GB:computer-and-apps                                                 | Sandboxes per work item (Linux) and subagent (Nimbus), destroyed when the task ends (`src/subagents.ts:505-507`, `src/workitems.ts:5941`). Main conversation has none (`src/subagents.ts:821-822`)          | A sandbox owned by the session instead of a task: `SandboxAssignment` on a bot's conversation (`src/subagents.ts:174-190`) and `HarnessOptions.env` (`src/chat.ts:380`) already resolve one per conversation | Part          |
| One microVM per person, shared by all their Bots; one screen per Bot                                                                   | GB:teams-and-enterprises#how-users-are-isolated                      | One `Session` DO per repository or instance                                                                                                                                                                 | Session = the person's workspace; one computer per session                                                                                                                                                   | Gap           |
| Filesystem: shared `/workspace`, Bots read each other's files                                                                          | GB:files-and-results#shared-computer-files                           | Nimbus: 10 GB SQLite disk, durable across eviction (Nimbus README). Linux: `/workspace` in DO SQLite, rest lost on stop (`@cloudflare/computer` docs/07_injected_service.md)                                | Nimbus `NimbusSession` (already deployed in `pi-superagent-sandboxes`)                                                                                                                                       | Part          |
| Terminal / root                                                                                                                        | GB:teams-and-enterprises#allow-sudo-on-bot-computers                 | Nimbus shell (60+ commands, bash 5.2, passwordless sudo); Linux root with apt (`sandbox/Dockerfile`)                                                                                                        | Same                                                                                                                                                                                                         | Has           |
| Browser with sessions that persist; sign in once for every Bot                                                                         | GB:computer-and-apps#sign-in-once                                    | Headless Chromium + `agent-browser` in the Linux image, for PR evidence only (`sandbox/Dockerfile:25,52`). Nimbus refuses puppeteer/playwright (`packages/worker/src/facets/wasm-swap-registry.ts:266-280`) | Agents SDK `Browser` (Browser Run, `agents/browser`, with a Pi Durable adapter `agents/browser/pi`), cookies saved to the computer between sessions (**UNVERIFIED**: CDP `Storage.getCookies`/`setCookies`)  | Gap           |
| Watch the computer; Take over for SSO, passkeys, CAPTCHAs                                                                              | GB:computer-and-apps#watch-computer-work                             | —                                                                                                                                                                                                           | Browser Run `liveView()`; Nimbus session URL with terminal, once a Nimbus router is mounted (`src/sandboxes.ts:10-13` returns 404 today)                                                                     | Gap           |
| Teach a task by demonstration (records the screen ≤10 min, makes a draft skill)                                                        | GB:skills-routines-and-automations#teach-a-workflow-by-demonstration | —                                                                                                                                                                                                           | No desktop or recording in Nimbus, the container or Browser Run                                                                                                                                              | Gap (no path) |
| Disk, update, recover, reset                                                                                                           | GB:computer-and-apps#update-recover-or-reset-the-computer            | `destroy()` only                                                                                                                                                                                            | Nimbus `files.*`, `destroy`                                                                                                                                                                                  | Part          |

### Connectors, tools, email

| Grok Bot                                                                  | Source                                               | pi-superagent today                                                                                                               | Built from                                                                                                                                                                                                             | Status      |
| ------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Connected apps available to every Bot; OAuth tokens held off the computer | GB:computer-and-apps#connect-an-app                  | GitHub through a GitHub App and a read-only `gh` path in the Worker (`src/github/gh.ts`); Slack app. Both bound to one repository | Each becomes a connector of the workspace; secrets injected by the host (Nimbus egress Fetcher `workspaceEgress()`, `@cloudflare/computer` git fetch wrapper `src/sandbox/linux.ts:69-97`), never in the sandbox's env | Part        |
| Custom MCP by URL or command                                              | GB:computer-and-apps#connect-an-app                  | — (`docs/PLUGINS.md` plans extensions, not MCP)                                                                                   | pi-durable `Extension` + `createRegistry` hot replace                                                                                                                                                                  | Gap         |
| Delegate coding to Cloud Agents on separate computers                     | GB:files-and-results#results-from-cloud-agents       | Work items: worker, sandbox, branch, draft PR, checks, merge (`src/workitems.ts`)                                                 | The GitHub connector keeps this as is                                                                                                                                                                                  | Has         |
| A permanent email address shared by the account's Bots                    | GB:computer-and-apps#give-your-bots-an-email-address | —                                                                                                                                 | Cloudflare Email Routing to the Worker (**UNVERIFIED** fit)                                                                                                                                                            | Gap (later) |

### Skills, routines, triggers

| Grok Bot                                                                                    | Source                                                                | pi-superagent today                                                                                                                           | Built from                                                                                                                                                                                     | Status |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Skill: saved from a task it just ran, rerun by name; one private library shared by all Bots | GB:skills-routines-and-automations#save-a-skill                       | —                                                                                                                                             | Files on the computer read through the env and listed in a `section()` (the pattern of pi-nimbus `src/self.ts` and `@howaboua/pi-durable-skills`; pi-durable 1.5.2 exports nothing for skills) | Gap    |
| Routine: a schedule ("every weekday at 8:00 AM"), ≥5 minutes apart, ≤50 per Bot             | GB:skills-routines-and-automations#create-a-routine, #manage-routines | `schedule` one-off and recurring with IANA time zone, durable, silent with `nothing_to_report` (`src/tools.ts:53-380`, `src/schedule.ts:263`) | Same, delivered to a bot's conversation                                                                                                                                                        | Has    |
| Event triggers: Slack, GitHub, Linear, Sentry, PagerDuty, email, webhook (bearer key)       | GB:skills-routines-and-automations#trigger-work-from-an-event         | Per-bot webhook triggers, bearer key stored hashed (`src/triggers.ts`); Linear, Sentry, PagerDuty point at them. GitHub, Slack: one session   | Email: `submitEvent` is the seam; per-bot Slack and GitHub triggers would call it too                                                                                                          | Part   |
| Run history, pause/resume                                                                   | GB:skills-routines-and-automations#manage-routines                    | Activity & Schedules sheet, cancel from the app (`src/activity.ts`)                                                                           | Same                                                                                                                                                                                           | Part   |

### Collaboration and memory

| Grok Bot                                                                                             | Source                                                     | pi-superagent today                                                                                  | Built from                                                                                                                                                                                       | Status      |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| A Bot sends an asynchronous message to another Bot, which wakes, handles it and replies later        | GB:chat-and-collaboration#let-bots-hand-work-off           | Main conversation ↔ subagents and work items through reports and follow-ups (`src/subagents.ts:321`) | `submit` to another bot's conversation in the same Harness with a `requestId` (exactly once); 1.6.0 `onAbort: "keep"` keeps "another agent's message" through an abort                           | Part        |
| Group chats of 2–6 Bots                                                                              | GB:chat-and-collaboration#start-a-group-chat               | Multiplayer people in one session (`test/multiplayer.test.ts`)                                       | —                                                                                                                                                                                                | Gap (later) |
| Memory: preferences, rules, facts, a dated log; saved on its own; per Bot, a few facts shared by all | GB:bots#what-a-bot-remembers, #across-chats-bots-and-calls | None beyond transcripts; `search_conversations` within one session (`src/search.ts`)                 | A conversation-scoped memory doc per bot + a session-scoped shared doc, rendered by `section()`, with remember/forget tools; recall memoized with `api.memo` (durable-bot `src/memory.ts:68-82`) | Gap         |
| Search across chats (`Cmd/Ctrl+K`)                                                                   | GB:chat-and-collaboration#find-prior-work                  | Session-wide search (`src/search.ts:188-262`)                                                        | Same                                                                                                                                                                                             | Has         |

### Approvals and security

| Grok Bot                                                                                                         | Source                                                     | pi-superagent today                                                                                                                                                   | Built from                                                                                                                                      | Status |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Auto Review on by default; an approval card shows the operation and its inputs; Allow once / Always allow / Deny | GB:approvals-security-and-privacy#review-an-action         | `work_item_ask` asks one question and the app shows a Decision Card (`src/workitems.ts:3000-3260`); bash denylist (`src/guard.ts`). No approval of a single tool call | pi-durable 1.6.0 gates: `beforeTool` returns `{ sleep: { signals } }`, the call parks with no invocation held; `harness.signal` on Approve/Deny | Gap    |
| Ask first / Allow automatically rules, ≤20 each                                                                  | GB:approvals-security-and-privacy#configure-auto-review    | —                                                                                                                                                                     | Rules in a session doc, read by the gate                                                                                                        | Gap    |
| Outgoing messages are drafts by default; email from routines always waits                                        | GB:chat-and-collaboration#review-a-draft-before-it-is-sent | The agent speaks only when a person must act or can use a result (PHILOSOPHY.md)                                                                                      | Gate on the outward tools                                                                                                                       | Gap    |
| Approvals from background work expire after 30 minutes                                                           | GB:approvals-security-and-privacy#if-you-dont-answer       | —                                                                                                                                                                     | A gate's `until`                                                                                                                                | Gap    |
| Logins filled from Vault without the Bot seeing them; Secure Forms                                               | GB:vault#how-a-bot-uses-vault                              | Bot token in the worker's env, masked in output, guard refuses commands that name it; "a default, not a security boundary" (README)                                   | Host-side injection (egress Fetcher, Browser Run with credentials set from a store the model never reads)                                       | Gap    |
| Spend: weekly usage pool                                                                                         | GB:../x-subscription/usage-limits                          | Daily ceiling, provider-refusal pause, mute (`src/model-spend.ts`), configured in the repository's file                                                               | Same mechanism, configured per workspace                                                                                                        | Part   |

### Surfaces and results

| Grok Bot                                                   | Source                                                                 | pi-superagent today                                                                                 | Built from                                                                                                                                          | Status             |
| ---------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Desktop and phone apps; one Bot list                       | GB:faq#which-platforms-are-supported, GB:mobile                        | Exact app for web, macOS and iOS from one contract (`app/`), with a sidebar of chats and work items | Same; the sidebar lists bots                                                                                                                        | Part               |
| Slack: mention or DM a Bot                                 | GB:create-a-team-bot#add-it-to-slack                                   | Slack mentions start or continue work items only; DMs ignored (README "Slack")                      | Slack thread = a bot conversation (durable-bot `src/agent.ts:160-185`)                                                                              | Part               |
| Voice chat, voice notes, phone calls, meetings, X          | GB:chat-and-collaboration#start-a-voice-chat, GB:meetings, GB:tag-on-x | —                                                                                                   | —                                                                                                                                                   | Gap (out of scope) |
| Pages: Bot-built reports and dashboards, shareable by link | GB:files-and-results#pages                                             | —                                                                                                   | Nimbus per-port preview URL and `apps.expose(port, {visibility:'public'})` (Nimbus SDK README), or pi-nimbus's versioned surface (`src/surface.ts`) | Gap                |
| Library of what a Bot made                                 | GB:files-and-results#find-a-page-later                                 | Work capsules per turn in the transcript                                                            | Files on the computer                                                                                                                               | Gap                |
| Notifications; "Needs you" first                           | GB:settings-and-notifications#control-notifications                    | "Needs you" leads the sidebar; a healthy state takes no space (PRODUCT.md)                          | Same                                                                                                                                                | Has                |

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
