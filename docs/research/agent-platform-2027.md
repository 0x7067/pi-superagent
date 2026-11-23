# Agent platform 2027: what pi-superagent has, and the next step for each part

Research date: 2026-11-22. The owner asked to pivot pi-superagent toward John Suh's "Agent platform 2027" blueprint
([post](https://x.com/john_ssuh/status/2124336124172935336), four images, eight sections), and to build it in a
self-serving way: the production workspace, which serves this repository, builds and uses each part as it lands, and
a tenant sets every part up by asking its agent rather than through a setting. This document records, section by
section, the blueprint's claim, what this repository has at `main` `3f51cb2`, what pi-durable, Nimbus or
`@cloudflare/computer` already provide, the smallest next step, and what that step departs from. Anything marked
**UNVERIFIED** has no primary source behind it or was not run.

Versions: `@earendil-works/pi-durable` 1.6.0, `@nimbus-sh/sdk` 0.22.0, `@cloudflare/computer` 0.11.1.

## Bottom line

- **Five of the eight sections are one or two attributes away.** Session and conversation (a reply tool), the inbox
  (a question kind of approval), listeners (a filter, an expiry and a batch window on a trigger), agent definitions (an
  agent on a bot template) and apps embedded in messages (a Library item shown in an iframe) each extend a concept that
  already exists. None of them needs a new concept.
- **Three sections reverse a decision in ADR 0001.** More than one computer per workspace, an access-controlled
  filesystem and agent-written extensions each change a line of [ADR 0001](../adr/0001-bots.md). They need the owner's
  decision and an ADR 0003 before code.
- **Two pieces are blocked upstream.** Cloning a checkpointed sandbox needs a snapshot or fork in Nimbus, which SDK
  0.22.0 does not have. A workflow step whose write needs a person's decision needs a Code Mode nested call that can
  park for approval, which pi-durable 1.6.0 does not allow; a write an Allow rule already covers does not wait.
- **The conversation change moves toward DeepSeek, not away from it.** Their
  [`replies.md`](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/main/prompts) delivers every
  human-facing message through a reply tool. Plain assistant text as the message is this repository's own choice.

## 1. Agents as actors

> Each agent harness runs in a fully independent runtime … separating the definition of an agent from its instances
> and sessions … a code-defined "Grokbot" model.

**Today.**

- A workspace is an actor; a bot is not. One `Session` Durable Object holds one pi-durable `Harness`
  (`src/session.ts:506,766`) and every bot of the workspace as a conversation in it (ADR 0001:31-39).
- Every chat runs the main agent. `createChat` configures it with `mainAgent` (`src/chat.ts:577-593`), and each open
  of the session resets a chat whose model, tools or extensions differ from the main agent's
  (`src/session.ts:884-897`).
- ADR 0001:46-48 says a template carries the tools and extensions a bot starts with. `BotTemplate` holds only a name,
  a picture, memory rules, skills and routines (`src/templates.ts:46-66`).
- No bot can load code it wrote. [PLUGINS.md](../PLUGINS.md) plans run-time extensions (Seam 3) and ships none, and the
  only `worker_loaders` binding is in the sandbox Worker (`wrangler.sandboxes.jsonc:17`).

**Upstream.** pi-durable stores the definition per conversation already: `AgentState` holds `extensions`, `tools`,
`modelTools`, `instructions` and `maxTurns`, set through `configure()` (`dist/harness/types.d.ts:487-525`), and
`Registry.install` replaces an extension while the session runs. It has no loader for code from another isolate.

**Next step.** Give `BotTemplate` an `agent` (extension and tool names, model, instructions), apply it in
`createChat` and on import, and make `session.ts:884-897` compare a chat with its template's agent instead of the
main agent. The general bot stays the default. Agent-written extensions come later, through PLUGINS.md Seam 3.

**Departs from.** Nothing for templates. Agent-written code goes past "bots are not a security boundary"
(ADR 0001:31-32), and a Durable Object per bot would reverse "a workspace is a `Session` Durable Object"
(ADR 0001:22-26).

## 2. Environments and computers

> Clones of checkpointed sandboxes across providers, and people's local computers. N agents work with M computers …
> configurable agentically.

**Today.**

- One Nimbus computer per workspace, shared by every bot (`src/computer.ts:12-54`), with Recover and Reset.
- Each subagent gets its own Nimbus sandbox (`src/subagents.ts:676-677`), three at once by default
  (`src/chat.ts:136`). A conversation maps to exactly one sandbox through `SandboxAssignment`
  (`src/subagents.ts:174-198`), which the harness's `env` hook resolves on every call (`src/chat.ts:626-634`).
- `SandboxPort` has two kinds, `nimbus` and the retired `linux` (`src/sandbox/port.ts:90`).
- No snapshot or fork: `NimbusSandbox` has exec, processes, files and destroy, nothing to clone
  (`node_modules/@nimbus-sh/sdk/dist/sandbox.d.ts:197-270`). `@cloudflare/computer` showed none either
  (**UNVERIFIED** in depth).
- No local computer. `src/devices.ts` holds sign-in tokens only.

**Upstream.** `HarnessOptions.env(target)` can return any environment per call, and equal `ExecutionEnv.id`s share
files (`dist/env/index.d.ts:304`). Sandboxes, providers and snapshots stay host concerns.

**Next step.** Make N:M an attribute of `subagent_spawn`: an optional `sandbox` of `own` (today's default),
`computer`, or another subagent's id to share its sandbox, and raise the concurrency limit per workspace. This covers
"one agent, five sandboxes" and many agents on fewer machines. A finished subagent destroys its recorded sandbox
today (`src/subagents.ts:512-519`), so a shared sandbox needs its own cleanup: only the sandbox's owner, never a
borrower, destroys it. Cloning waits for Nimbus. A person's computer would be a
new `SandboxKind` speaking over a device-token socket, the largest step here.

**Departs from.** ADR 0001:69-75 (one computer per workspace; a subagent's sandbox is a throwaway for one job). A
local computer cannot get the egress signing that keeps secrets off the machine (ADR 0001:76-77) and needs an approval
per command.

## 3. RBAC-ed filesystem

> A shared POSIX filesystem in the cloud with access controls separate from the computer … agents like humans, or
> permission granted by who initiated the turn, or both.

**Today.**

- The computer's disk holds `skills/`, `demonstrations/`, `email/` and `.pi/mcp/`. Pages live in the session's
  SQLite (`src/pages-store.ts:7-23`), memory in pi-durable documents, credentials sealed in session storage
  (`src/secrets.ts`), never on the computer.
- Everything on the computer is readable by every conversation (`src/computer.ts:51`). A workspace has one owner and no
  members (`src/workspaces.ts:55-58`).
- The person of a turn already exists: `admitPrompt` binds the verified identity to a submission and `personOfTurn`
  reads it (`src/prompt-identity.ts:14-18`). Only the approval gate and closing a chat use it. Routines, triggers and
  reports carry no person.
- Every Nimbus sandbox opens as the fixed subject `agent`, which is also part of the sandbox's Durable Object name
  (`src/sandbox/nimbus.ts:19,49,115`).

**Upstream.** Nimbus core has POSIX ownership, `registerSharedDirectory` with setgid and default ACLs, mountable VFS
backends with a read-only mode and an R2 example, and a scoped `session({shellId, cred})` that acts only as its
identity (core README:226-230,458-622; SDK README:112-121).

**Next step.** Make the turn's person an attribute of the environment: in the `env` hook, read `personOfTurn` and open
a scoped Nimbus session with that person's credential (or `agent` when there is none), then mark folders shared or
owned with `registerSharedDirectory`. Changing `NIMBUS_SUBJECT` instead would open a different sandbox, since the
subject is in its name. Give routines and triggers a `by` so background turns run as whoever set them up.

**Departs from.** "Bots are not a boundary" (ADR 0001:31-32). It needs workspace members, which do not exist. `.env`
files on the computer would contradict ADR 0001:76-77; secrets stay in the vault and the egress.

## 4. Separation of session and conversation

> Content intended for the user is posted through a tool call rather than by exposing the assistant messages of the
> session. Direct access to sessions is for inspecting and debugging.

**Today.**

- The app streams the run's assistant text (`app/app.ts:2733-2735`) and folds tool calls into Work Capsules. The
  prompt tells the agent that any text it writes is a message a person receives (`src/chat.ts:463-469`), which is why
  `nothing_to_report` (`src/tools.ts:834-897`) and the empty-answer nudge (`src/empty-answer.ts`) exist.
- Slack posts the run's raw final answer (`src/slack.ts:697-705`).
- Three paths already deliver through a tool: `send_email` (`src/email.ts:407-507`), `post_to_group`, which writes an
  `app.bot-post` entry (`src/group.ts:35-39`, `src/protocol.ts:490-517`), and a subagent's `report_to_parent`.

**Upstream.** Custom entry kinds (`defineEntry`), `afterRun` hooks and `Conversation.watch`. pi-durable's `InboxDoc` is
the queue of a conversation's inputs, not a person's inbox.

**Next step.** Widen `post_to_group` into a `reply` tool that writes the same `app.bot-post` entry in the bot's own
conversation. The app shows posts as the conversation and folds the assistant's text into the turn's work, Slack posts
the run's posts instead of its answer, and the sidebar preview reads posts only. "No post" replaces
`nothing_to_report` and the empty-answer nudge.

**Departs from.** Nothing in DeepSeek's prompts. It changes this repository's prompt, so the pull request needs the
owner's approval and the reason (AGENTS.md).

## 5. Inbox

> A focused inbox of approvals and questions, with tenant-specific apps for reviewing work that needs a person.

**Today.**

- "Needs you" lists the session's parked approvals (`app/app.ts:2591-2622`, `app/app.contract:3057-3084`), gated by a
  pi-durable `beforeTool` sleep on an `app.approval` signal (`src/approvals.ts:40-65,611-650`).
- A question is plain assistant text: `ApprovalKind` has no question (`src/protocol.ts:99`).
- Secure Forms ("Waiting for you") sit in Settings → Vault only (`app/app.contract:4404-4409`).
- Each workspace is its own inbox; `WorkspaceSummary` has no pending count (`src/workspaces.ts:67-72`).

**Upstream.** `defineSignal`, tools that park on `{sleep:{signals,until}}`, and `harness.signal()`. pi-durable's README
example `app.ask-person` is this exact pattern.

**Next step.** Add `question` to `ApprovalKind`, made by an `ask` tool that parks on the same signal and gets the answer
in the decision's `body`. Fold Secure Forms into the same list, and give `WorkspaceSummary` a count so the workspace
list becomes one inbox across workspaces. A review app is a Library page embedded in the card (section 8).

**Departs from.** Nothing: PHILOSOPHY.md already asks for "one concrete question at a time, in a structured form".

## 6. Listeners, monitors, single-tenant data

> Agents define streams of events per tenant and translate them, deterministically or agentically, into signals,
> built on the fly. "Emails from acmecorp.com, time-sensitive, for the next week."

**Today.**

- A trigger is a webhook or an email alias plus an instruction (`src/triggers.ts:35-50`). Every admitted event is a
  full agent run; the only steps before it are dedupe and the spend and mute gates (`src/triggers.ts:336-372`).
- Email has no sender or domain filter. Routines repeat at most every five minutes and have no end date
  (README:604-620).
- No outbound stream: nothing holds a WebSocket, SSE or poll to an outside source.
- README:826 still says email triggers are not built; README:845 and `src/email.ts` say they are.

**Upstream.** `defineTask` with `sleepUntil` and sleeps that wake on a signal or a deadline cover expiry and batching.
No stream primitive; a socket held by a Durable Object is host code (**UNVERIFIED**).

**Next step.** Give `Trigger` three attributes that `create_trigger` and `change_trigger` set on the fly: `until`
(expiry), `match` (a deterministic predicate over sender, domain or a JSON path, checked before admission) and `batch`
(a window that gathers events in a sleeping task and submits them once). A pull source is a routine that feeds a
trigger.

**Departs from.** Nothing found. DeepSeek's `subscriptions.md` records trigger filtering as its own step; expiry is not
in what was read.

## 7. Workflows

> Durable, code-defined workflows per tenant mixing agentic and deterministic steps, not drag-and-drop.

**Today.** Routines and triggers deliver an instruction, so every run costs a model turn. Skills are procedures in
prose. Code Mode scripts are journaled and replayed after a restart and can call a model (`models.classify()`), but a
script is not saved or named, and a nested call cannot wait for an approval (README:233-234). Follow-ups are capped at
2 per run and 3 per chain.

**Upstream.** `defineTask` with phases, sleeps, signals and child tasks, but tasks cannot be added at run time
(PLUGINS.md:153-156). Whether a host can start a `ToolTask` without a model turn is **UNVERIFIED**.

**Next step.** Give a skill an optional `workflow.js` beside its `SKILL.md`, and let a routine or a trigger run it
through Code Mode with no model turn. Code Mode's replay is the durable engine; a long wait is a follow-up schedule
with state in `store`.

**Departs from.** A step that writes outward needs the upstream change for a parked nested call. The 30-minute expiry
of background approvals and the follow-up caps limit long horizons.

## 8. Apps

> Every interface is an app in the tenant's filesystem that the tenant can customise, `/conversations` included.
> Containers: in messages, app-centred with chat in a sidebar, canvases, windows, panels.

**Today.**

- `publish_page` and `save_result` copy files into SQLite; publishing again with the same id keeps the link
  (README:90-101).
- Pages are served with `Content-Security-Policy: sandbox` without `allow-same-origin` and `frame-ancestors 'self'`
  (`src/pages.ts:507-524`), so they reach nothing of the app. The Library opens them in a new tab.
- Exact renders an iframe already, for the computer's screen (`app/app.contract:3890`).
- In-chat cards are fixed shapes: the trigger, connect and approval cards.
- The app itself is one build from this repository. Only the repository's own bot can change it, by a pull request.

**Upstream.** Nimbus `apps.expose` serves live processes (considered and rejected in ADR 0001:108-114). pi-durable has
no UI primitive. Whether Exact can load a contract at run time is **UNVERIFIED**.

**Next step.** Make "embed" an attribute of a Library item: the message shows the page in a sandboxed iframe, which
`frame-ancestors 'self'` already allows. Then one narrow bridge: a `postMessage` from the page becomes the person's
next message to the bot that made it, sent only on the person's click and marked as coming from the page.

**Departs from.** ADR 0001:110-118 ("a page can reach nothing of the app"). Page content may come from untrusted
input, so a bridged message must not count as the person's own word for approvals, and shared links get no bridge.
A tenant's own `/conversations` needs a build per tenant, which does not exist.

## Sequence

Each step makes the next easier for the production bot to build itself.

1. **Reply tool** (section 4). Everything after it reports through posts, so build it first.
2. **Questions in the inbox** (section 5). The building bot asks through the inbox instead of in prose.
3. **Trigger `match`, `until`, `batch`** (section 6). The production bot can listen to its own CI and deploy events
   and act only on what matters.
4. **Agent on a bot template** (section 1). A builder bot gets its own definition beside the general one.
5. **Embedded pages and the bridge** (section 8), which also gives the inbox its review apps.
6. **Skill workflows** (section 7), first for steps that only read; outward writes wait for pi-durable.
7. **Subagent sandbox sharing** (section 2), after ADR 0003.
8. **Person-scoped files** (section 3), after ADR 0003 and workspace members.

## What needs the owner

- Approval of the reply-tool prompt change (section 4).
- How far computers go beyond ADR 0001: shared or pooled subagent sandboxes, more than one computer, a person's own
  machine (section 2).
- The access model: agents as people, the person of the turn, or both; and workspace members (section 3).
- Where the filesystem lives: the Nimbus computer with shared directories, or a mounted layer such as R2 or JuiceFS
  (section 3).
- Who may load agent-written code, and where (section 1).
- Whether a page may read workspace data, beyond the click-only bridge (section 8).
