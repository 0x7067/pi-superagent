# ADR 0003: Extensions a bot writes, and the person's laptops

Status: accepted by the owner on 2026-11-23. Part 1 (extensions) is built with this record; part 2 (laptops) is decided
here and built in the next pull request.

## Context

A bot can write code today in two places: on the workspace's computer, where it runs with the computer's tools, and
as a `workflow.js` script that pi-durable runs step by step. Neither gives the bot a tool of its own: a bot that does
the same three-step job every morning repeats the steps, and a person cannot see or approve the code that does it.
[PLUGINS.md](../PLUGINS.md) (Seam 3) found the way: a Worker Loader isolate that gets no network and no secrets, which
can add a tool without reading the session's storage. Code someone else writes was the case it imagined. A bot that
writes its own tools is the case that matters first.

Separately, a person's own machine holds what the cloud computer cannot: local files, local sign-ins, local apps. The
owner asked that a bot reach it, with no open ports and under the same approvals as everything else.

PHILOSOPHY.md decides both: take as little human attention as possible, and give as much value as possible. A person
reads code once, when it changes, rather than approving each step it takes. A laptop is another computer of the
workspace rather than a new concept.

## Decision

### Part 1: extensions a bot writes (built)

- **An extension is a file the bot writes**, `extensions/<name>.js` on the workspace's computer: an ES module that
  exports a `tools` array, each with a name, a description, JSON-schema parameters and `execute(args, { tools })`. The
  bot calls `load_extension` with its name (`src/extensions.ts`).
- **It loads only after the person approves that exact content.** `load_extension` parks on an inbox card, as `ask`
  does: kind `extension`, the tools it defines, and the code whole, or for a changed extension the line diff from the
  version the person last approved. Load or Deny; no Always allow. Background work waits 30 minutes, as any approval
  does. Before the card is shown, the module is described in the same sealed isolate (no tools, no network, no
  secrets), so a module that does not load, or whose tools do not hold together, is refused to the bot and never reaches
  the person. "Loads" means its tools become the bot's.
- **Approval is pinned to a hash.** The session stores, per extension, the approved code, its SHA-256, its tools, the
  bot that owns it, who approved it and when (`BotExtensions`, a session document). Every call of an extension's tool
  reads the file again and compares its hash: an edited or deleted file refuses to run and tells the bot to call
  `load_extension` to show the person the change. Calling it again with unchanged code asks nothing.
- **It runs in a Worker Loader isolate**: `globalOutbound: null` (no network), an empty `env` (no secrets, no
  bindings), a CPU limit of 30 seconds, and one module set per hash. It acts on the world only by calling the bot's
  existing tools through an RPC bridge: `await tools.read({ path })`, `await tools.bash({ command })`. Each such call is
  a nested pi-durable tool call (`api.executeTool`), so the approvals gate, Auto Review and its rules apply to what the
  extension does exactly as to the bot's own calls. A nested call cannot wait for a person, so an outward call that
  needs approval is refused to the extension with that reason; an Allow rule lets it run. The bridge refuses
  `load_extension` and the extension tools themselves.
- **Tools only.** No hooks, wraps, prompt sections, tasks or documents: each would hand run-time code a closure or a
  stored record the harness must trust after a restart (Seam 3).
- **An extension belongs to the bot that wrote it.** Its tools are named `<extension>_<tool>` and join only that bot's
  tool list; another bot neither sees them nor takes the name. Limits: 20 extensions per workspace, 10 tools each,
  20,000 characters of code.
- **It travels with the bot's template.** `share_bot` carries the extensions the bot owns as the person approved them,
  not as the files are now. Importing a template writes no file: the copy's setup, the same onboarding as
  `workflow.js`, shows each extension's code, and only once the importer agrees does the bot write it and call
  `load_extension`, which shows the importer the card.
- **Subagents do not load extensions.** Only the workspace's bots (Main included) select the extension's registry;
  a subagent's sandbox has no `load_extension` and no extension tools.
- **The binding.** `wrangler.jsonc` gains `"worker_loaders": [{ "binding": "LOADER" }]`, a binding, not a Durable
  Object migration, so a rollback removes it cleanly.

Considered and set aside: running extensions in pi-codemode's QuickJS sandbox, which the agent's code mode already
uses. Worker Loader gives the module a real V8 isolate of its own, with network access denied by the platform rather
than by the absence of a function, and costs no WebAssembly interpreter in the session's isolate.

### Part 2: the person's laptops (decided, built in the next pull request)

- **A laptop is another computer of the workspace.** The cloud computer stays; a person connects their own machines as
  extra computers.
- **One connector, two hosts, shipped together**: a small CLI daemon for macOS and Linux, and the native Mac app hosting
  the same connector, on one protocol. It signs in with a device token and opens an outbound socket only: no open
  ports.
- **Several machines per person.** On connect each reports its name, OS, shell and home folder. The bot sees the
  connected machines in its tool description and picks one by name.
- **The bot chooses the computer**, under one rule in the tool description: "the laptop for what only the laptop has
  (local files, local sign-ins, local apps), the cloud computer for everything else". Every command shows in the chat
  where it ran.
- **Scope is the whole machine**, anything the person's user account can reach, so every laptop tool call, reads
  included, goes through the approvals gate. Auto Review rules can pre-allow commands and paths; anything else waits in
  the inbox.
- **Workspace secrets are never sent to a laptop.** Commands there use the person's local sign-ins and environment.
- **Offline is immediate.** A call to a laptop that is not connected returns "laptop offline" at once; the bot does what
  it can on the cloud computer and tells the person in one line what waits on the laptop. No hidden waiting.
- **Only the workspace's bots use laptops**, Main included; subagents never do.

## Deferred

Recorded so a later change starts from the reason, not from scratch. None is built.

| Item                                                            | Why it waits                                                                                                                | What reopens it                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Step 7: subagents sharing a sandbox or the workspace's computer | Each subagent's own sandbox keeps its work from touching another's ([ADR 0001](0001-bots.md)), and no task has needed more. | A real task that needs a subagent to work on another's files or on the workspace's computer. |
| Step 8: person-scoped files and workspace members               | Workspaces stay single-owner.                                                                                               | A second person who needs to share a workspace.                                              |
| Cloning a sandbox                                               | Copying a sandbox's disk by hand is slow and fragile.                                                                       | Nimbus offering snapshot or fork.                                                            |
| Workflow steps that wait for approval                           | A pi-durable script cannot pause for a person, so a nested outward call is refused (as from an extension).                  | pi-durable letting a script pause for approval.                                              |
| The Code Mode overlap issue for pi-durable                      | Kept as a draft, unfiled, until the owner asks ([draft](../research/codemode-overlap/README.md)).                           | The owner deciding to file it.                                                               |

## Consequences

- A bot can turn a repeated job into a tool the person read once. An edit costs the person one more look at a diff, and
  nothing runs that they did not see.
- An extension adds no power the bot lacked: everything it does is a call the bot could make, behind the same gate.
  What it adds is a cold isolate start on its first call per version, and code a person must read.
- An outward action from inside an extension needs an Allow rule, since the extension cannot wait for an answer. Until
  workflow steps can wait for approval, the bot makes such a call itself.
- A laptop widens what the bot can reach to the person's whole machine, which is why every laptop call asks first
  unless a rule the person made says otherwise.
