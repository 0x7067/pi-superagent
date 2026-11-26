# Plugins

A plugin is an extension this repository did not write itself. The unit already exists: an `Extension` in
`@earendil-works/pi-durable` 1.6.0 is `{ name, namespace?, tools?, sections?, hooks?, wraps?, tasks? }`
(`node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts`), `defineExtension` only types it, and a
`Registry` composes the installed ones by name. [`src/chat.ts`](../src/chat.ts) installs a fixed list of them
today, in a fixed order.

This document plans three ways to bring an extension in from outside that order, in the sequence they should be
built. It ships no code, no `plugins/` folder and no change to the workspace's settings ([`src/settings.ts`](../src/settings.ts)): a plan is
cheaper to argue with than a design that is already wired in.

## What the platform gives, and what it does not

Every claim here is checked against the installed package (`dist/harness/*.d.ts`, `dist/harness/*.js`,
`dist/documents.js`) or against a file in this repository.

- An extension is a plain object read by `resolveAgent` (`dist/harness/agent.js`): `section(key, render, { tag })`
  builds a prompt section and `hook('name', handlers)` builds handlers matched by task name, and both are just
  fields of that object. A conversation's stored agent
  names its extensions, and a name the registry no longer holds is skipped (`selectExtensions`), so uninstalling one
  leaves stored conversations readable.
- Installed is not selected. `AgentState.extensions` is a stored list of names — "An array selects exactly these
  extensions, in order" — and `tools` is a stored list of names as well.
- `defaultAgent` in [`src/chat.ts`](../src/chat.ts) sets both arrays, so a main conversation carries the list it was
  created with. [`src/session.ts`](../src/session.ts) rewrites it at session start only when it is out of date, judged
  by `agent.mainTools.every((name) => tools.includes(name))`: an extension that adds a tool reaches an existing main
  conversation at the next session start, and one that adds only a section does not. `upgradeIdle` in
  [`src/coding.ts`](../src/coding.ts) is the same move for a worker's stored agent.
- A task definition is selected by nothing: "Resolved by name for every task, whichever conversations select this
  extension." Once an extension is installed, its tasks run.
- Names collide in three places and only one of them is loud:
  - tool names: `composed.set(tool.name, tool)` — the last selected extension wins, silently;
  - section keys: `sections.set(section.key, section)` — the last wins, silently, and `instructions` is reserved;
  - task names: `new RegistryState` throws `Task <name> of extension <n> is already installed`, so the install, and
    the session opening, fails.
- `wrapTool` and `wrapSection` change what another extension provides. `applyWrap` returns silently when its target
  is not there, so a wrap of a tool or section that is absent or comes later does nothing, without a word.
- An extension has no `docs` field and cannot gain one. A document is a `defineDoc` token with a `kind`, a
  `version`, a scope and an optional `migrate`, and typed access checks the stored record with
  `checkRecordScope`/`checkRecordVersion` (`dist/documents.js`). The store does not record which plugin wrote a
  kind.
- A `Registry` has no dynamic entry point: an extension exists when its module is imported, and a Worker bundles its
  imports at deploy (`vite build`, run again by `pnpm check`). Code cannot arrive at run time except through Worker
  Loader, which [`wrangler.jsonc`](../wrangler.jsonc) does not bind. The one `worker_loaders` binding in this
  repository is in [`wrangler.sandboxes.jsonc`](../wrangler.sandboxes.jsonc), where Nimbus spawns its isolates.

## Seam 1: plugins in this repository

The smallest seam, and the one that removes the hard-coded list. Today an extension is named in three places:
`registry.install(...)` in [`src/chat.ts`](../src/chat.ts), the `defaultAgent` extension and tool arrays beside it,
and `coding.agent(roleExtensions, controls)` for the agents with a computer or a sandbox
([`src/chat.ts`](../src/chat.ts), [`src/subagents.ts`](../src/subagents.ts)).

- `plugins/<name>/index.ts` exports one `Extension`, built with `defineExtension`.
- `src/plugin.ts` adds `definePlugin({ name, extension, enabledBy })`, a local identity function that types the pair
  the way `defineExtension` types an extension. `name` must equal `extension.name`; `enabledBy` says whether the
  plugin belongs to the main conversation, to workers, or to both.
- `scripts/plugins.mjs` writes `src/plugins.generated.ts`: one import per `plugins/*/index.ts` and one array, so
  the install order is data and its content is alphabetical. `node scripts/plugins.mjs --check` fails when the file
  differs from what the folder would generate, the way `wrangler types --check` fails on a stale binding file.
  `pnpm check` adds that flag after the formatter.
- `pnpm plugins:new <name>` writes the folder from a template and regenerates the file.
- One existing extension moves onto the seam as the proof. `deployed-version` is the smallest: one tool, no task, no
  document ([`src/chat.ts`](../src/chat.ts), [`src/tools.ts`](../src/tools.ts)). `search` follows by moving
  the `conversationSearchExtension` and its tool. Keep `search_history` in the chat extension until a separate move
  can carry its child conversation and task together ([`src/search.ts`](../src/search.ts), [`src/chat.ts`](../src/chat.ts)).

**What it proves.** The extension API is the whole surface a plugin needs, and the install order can be read from
the folder instead of from a line of code. A move that keeps the extension's name changes no behaviour.

**What it costs.** One file per plugin and a generated file that must be regenerated in the same commit. Review
reads the generator and the folder; nobody reads the generated file, and a reviewer who does has learned nothing
about the plugin.

**What can break.** A rename. The main conversation's stored agent names `deployed-version`; a plugin that keeps the
folder name and changes the extension name leaves that stored name resolving to nothing, and the tool silently
disappears from a conversation nobody re-created. The check script asserts `name === extension.name` and a test
asserts the extension names the session installs are the ones stored conversations already name.

**Proof.** `pnpm test --changed <base>` reaches
[`test/chat.test.ts`](../test/chat.test.ts) and [`test/prompt.test.ts`](../test/prompt.test.ts), which build the real
harness; the moved extension keeps its tool in `agent.mainTools` in the same position, and the prompt test's
expected section text stays the same. The generated file is checked by `pnpm check` in CI.

**Rollback.** Revert the commit. The extension name does not change, so stored agents still resolve it; the generated
registry installs it again. No document, no Durable Object class, no migration, so there is nothing in storage to undo.

## Seam 2: external plugins as npm dependencies

A plugin someone else writes ships as a package, and the dependency is the declaration: no list to maintain.

- A package is a plugin when its `package.json` carries a `pi` field, such as
  `"pi": { "durable": "^1.5.2" }`. That field is the whole contract: the range it was written against, and the
  entry point its exports name. The exported extension's `name` is the plugin's name.
- One generated module, `src/plugins.external.generated.ts`, imports the `plugin` export of every dependency with
  that field, so the bundle contains exactly the installed plugins and the imports are visible to `vite build`.
- The workspace's settings gain one key: `plugins: [linear]`, a list of names. It is validated in `parseSettings`
  ([`src/settings.ts`](../src/settings.ts)) beside `maxDailySpend` and `record`, and a name no bundled plugin
  provides is refused when the settings are written, with the name it does not know, so the settings stay as they
  were until it is fixed.
- The enabled list decides what is **installed**, at the registry built in `#initialize`
  ([`src/session.ts`](../src/session.ts)), not what a conversation selects. A plugin with a task cannot be installed
  and disabled, because a task resolves whatever the conversation selects.
- `pnpm check` runs `node scripts/plugins.mjs --check`, which fails when: the generated module is stale; two plugin
  packages declare the same plugin name; or a `pi.durable` range does not match the installed version. The range is
  evaluated by a SemVer range matcher against `node_modules/@earendil-works/pi-durable/package.json`. For example,
  `^1.5.2` accepts `1.6.0` and rejects `2.0.0`. Reject invalid ranges and test supported ranges at their boundaries.
- Versions are pinned by the lockfile like every other dependency, and CI installs with `--frozen-lockfile`.

**What it proves.** An extension written outside this repository can be composed into the same registry, read the
same documents and add tools to the same agent — and the only new setting is a list of names.

**What it costs.** A dependency that must be kept in step with `pi-durable`, a generated module that must be
regenerated, and a compatibility check that has to be maintained for as long as the contract exists.

**What can break.** The risks the plan's table collects: a silent tool or section collision, a task name another
plugin could take, a plugin's document migration failing on a stored value, a transitive dependency's weight in the
Worker bundle, and a plugin whose wrappers run before the extension they wrap.

**Proof.** A test that installs two stand-in plugins kept in `test/` — one with a tool and a section, one with a
task — and asserts that the enabled one is offered, the disabled one's task does not resolve, and a duplicate task
name fails the install with the harness's own message. The check script gets its own Node test: a stale generated
file, a mismatched range and a duplicate name each exit non-zero.

**Rollback.** For a plugin with tasks, first deploy a version that keeps their definitions and stops creating new
ones. Let existing tasks finish or cancel them through the harness, then verify no nonterminal tasks remain by name
before removing the dependency. The next session skips missing extension names in stored conversations. Retained
documents stay subject to the plugin's retention policy.

A task that is still persisted when its definition is gone is neither run nor discarded. The scheduler refuses it
with the blocked reason `missing_task` (`BlockedReason` in `dist/harness/scheduler.d.ts`), and the Activity sheet
lists it first, in words a person reads: "Stopped: what runs this kind of work was removed. It goes on once that is back."
([`src/client/activity-tree.ts`](../src/client/activity-tree.ts)). It waits there, and installing the plugin again
resumes it, because a registry change wakes the scheduler to reconsider blocked tasks — which is why the order above
drains or cancels them deliberately instead of relying on removal to end them.

## Seam 3: plugins loaded at run time

Built for one case, code a bot writes for itself, as tools only: [ADR 0003](adr/0003-extensions-and-laptops.md) and
[`src/extensions.ts`](../src/extensions.ts). Its module comes from the bot's computer, and runs only once the person
approved its exact content.

The only way code can arrive after deploy. Recommended only for code someone else writes, where the alternative is
running their module in the agent's isolate.

- [`wrangler.jsonc`](../wrangler.jsonc) has `"worker_loaders": [{ "binding": "LOADER" }]`, in production and in
  the `verify` environment: a binding, not a Durable Object class, so no migration. The agent calls
  `LOADER.get("extension-<hash>", () => ({ compatibilityDate, mainModule, modules, globalOutbound: null, env: {},
  limits: { cpuMs } }))`, so one approved code is one isolate, then `getEntrypoint()` and its `describe` or `run`
  (workers-types `WorkerLoader.get`, `getEntrypoint`).
- What is installed is an `Extension` of this repository, `bot-extensions`: `load_extension`, and for each approved
  extension its tools as thin proxies that pass JSON arguments into the isolate and its JSON result back. Only tools:
  no sections, wraps or hooks. `globalOutbound: null` denies the isolate the network, and its `env` is empty. It
  reaches the bot's own tools only through an `RpcTarget` bridge the proxy passes it, and each call there goes through
  the bot's approvals.
- No durable documents of its own. A document token needs a `kind` and a `version` the harness can trust for a
  stored record, and a module that arrives at run time cannot be trusted with either. What the person approved, each
  extension's code, hash, tools and owning bot, is in the session document `app.bot-extensions`, which the harness
  owns.
- No tasks. A task's phases receive `RunningTask` and `TaskRuntime`, and `commit()` takes a callback over the
  transaction — a closure, which cannot cross RPC, and which must exist at every invocation after a restart, when the
  loaded isolate is long gone.
- The sandbox cost, plainly: the module text is the bot's file `extensions/<name>.js` on its computer, read and
  hashed at every call; a new hash is a new isolate with its own cold start and memory, in the request path of the
  bot's tool call. A call is held to its CPU limit, but one that waits on nothing past that still holds the tool call
  open until the request gives up.

**What it proves.** Third-party code can contribute a tool without being able to read the session's storage, call
another plugin, or open a Durable Object.

**What it costs.** A second execution model to test (workerd in workerd), a place to store plugin source, a
compatibility and size policy for what may be loaded, and a proxy layer whose failures have to be attributed to the
plugin in the session's reports (`report(error, from)` takes an extension name).

**What can break.** A loaded extension that waits on nothing holds a tool call open until the request gives up. An
edit of its file changes nothing between two messages: each call checks the file's hash against the approved one and
refuses until the person approves the change. The module text is a new deployment surface, and who may put code
there is the person's approval of each extension and each change.

**Proof.** `test/extensions.test.ts` loads, approves and runs extensions in the real Worker Loader of Vitest's
workerd, a module that does not load and one that reaches for the network included; the `verify-pi-superagent`
skill drives the real model through writing, approving and running one.

**Rollback.** A rollback of the deploy (`wrangler rollback` to the previous version) takes the binding away with that
version, cleanly, since a binding is not a migration. The approval records stay: they are in the session document
`app.bot-extensions`, which older code does not read, so the bots lose their extension tools and `load_extension`
until a deploy with this code reads the same records again. The tool names stay in each bot's stored agent, where a
registry without them offers nothing.

## Rules that keep it from becoming a mess

**Names.** Every name a plugin contributes is prefixed with the plugin's name, and the prefix is checked:
tool `linear_search` for plugin `linear`; section key `linear-hints`, which also has to match the harness's
`^[a-z][a-z0-9_-]*$`; task `linear-refresh`, because a task name is global once installed. The failure mode is
named in each case: a duplicated tool name or section key silently replaces the earlier one, and a duplicated task
name fails the session's opening — the worst of the three, because it takes the session down rather than one tool.

**The version a plugin declares.** An in-repo plugin names the `pi-durable` version in its `definePlugin` call; a
package names it in its `pi.durable` range. Either is checked against the installed version in `pnpm check`. The
reason is that a field the installed version ignores fails silently (a tool's `executionMode`, a section's `tag`),
while a shape it requires fails at load.

**Documents.** A plugin that needs a document defines it with `defineDoc`, its own `kind` prefixed by the plugin
name (`linear.cache`, as the repository's own kinds are prefixed `app.`), and its own `version` and `migrate` — the
shape [`src/subagents.ts`](../src/subagents.ts) already uses for `app.subagents` at version 2. Nothing migrates at
deploy: `materializeDocumentValue` runs `migrate(value, fromVersion)` when the document is read, and throws when the
stored version is older and there is no `migrate`, and when it is newer than the definition — which is what a
rollback to a build without the new version meets. So a plugin's migration is tested against a fixture of the
previous version, and a plugin that cannot write one ships a new kind instead.

**What a plugin may not do.** It may not:

- open its own Durable Object: a class in [`wrangler.jsonc`](../wrangler.jsonc) is a migration that cannot be rolled
  back, and `AGENTS.md` says so; a plugin that needs storage uses its documents;
- add a key to the workspace's settings: they are one workspace's, validated in `parseSettings`, and a plugin's own
  configuration is prompt text or a document its code seeds;
- register a task whose name another plugin could take — see Names;
- provide a tool name or a section key it does not own, in order to replace another extension's: the composition keeps
  the last one silently, and `wrapTool`/`wrapSection` are the way to change another's work, with the harness
  checking that a wrapper does not rename its target (`applyWrap`).

**Order.** The generated array is alphabetical, and a plugin that wraps another's tool or section declares that
dependency in `definePlugin`, which the generator sorts by. Without it the wrap is a silent no-op, because
`applyWrap` returns when the target is missing.

## The philosophy test

[PHILOSOPHY.md](../PHILOSOPHY.md) asks for few concepts and few settings. A plugin system is usually a new concept; here
it is not:

- **The concept is already there.** `Extension` is what this repository composes its own features from — the list
  installed in [`src/chat.ts`](../src/chat.ts) — and a plugin is an extension whose module lives somewhere else. Nothing new is
  introduced to the agent: no lifecycle, no plugin API, no install DSL, no loader in seams one and two. The only new
  thing is where the list of installed extensions comes from.
- **The only setting is a list of enabled names.** `plugins: [linear]` in the workspace's settings, read the way
  the rest of them are read, kept nowhere else. A plugin's own switches would be settings of its own, which the
  philosophy sends back as prompt text or as a default — hence no `plugins.<name>:` block.
- **The claim that "an extension someone else wrote" is not a new concept** holds only while `definePlugin` stays a
  typed pair of an `Extension` and a name. The moment it grows its own `docs`, `settings` or `routes`, it is a
  second extension API, and that is refused.

What would be refused, with its reason:

- **a config that ships code at run time without Worker Loader** — the Worker bundles its imports, so any other
  route is code from a URL evaluated in the agent's isolate, with the agent's bindings;
- **a plugin API that duplicates the extension API** — two ways to declare a tool is two concepts for one thing;
- **a plugin setting beyond the enabled list** — a default replaces a setting, and a team's preference is prompt text;
- **a plugin store, a plugin registry endpoint or a plugin version negotiation at run time** — seam 2's lockfile and
  `pnpm check` already answer which version runs, once, at build.

## A staged plan

| Phase | Ships                                                                          | Proves                                              | Ends with                          |
| ----- | ------------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------- |
| 0     | This document.                                                                 | Nothing runs.                                       | A decision on the open questions   |
| 1     | `plugins/`, `definePlugin`, generated registry, scaffolding, one move          | The extension API is enough; order is data          | A second plugin is cheap           |
| 2     | Package contract, generated imports, the enabled list, the compatibility check | Someone else's extension composes into the registry | An external plugin is a dependency |
| 3     | Worker Loader binding, proxy extension, module storage                         | Untrusted code contributes a tool                   | A policy for who may load code     |

Each phase ships on its own, with no phase depending on a later one. Phase 1 has no configuration at all: an in-repo
plugin is installed when it is in the folder.

**Risks, across the phases.**

| Risk                                                  | Where it bites                                                     | Mitigation                                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| A silent tool or section collision                    | A plugin provides a name another extension provides                | Prefixed names, checked for in-repo plugins by `pnpm check`; the harness keeps the last one without a word     |
| A task name another plugin could take                 | `install` throws and the session does not open                     | Plugin-prefixed task names, and a test that installs every bundled plugin into one registry                    |
| A plugin's document migration breaking a session      | First read of an old document after a deploy                       | Pure `migrate` tested against a previous-version fixture; a new kind instead of a migration when in doubt      |
| A transitive dependency's weight in the Worker bundle | `wrangler deploy --dry-run` in `pnpm check`, and the deploy itself | The dependency is pinned; the dry run is the measurement, and a size it can no longer meet is a reason to stop |
| A plugin that runs before the ones it depends on      | `applyWrap` finds no target and does nothing                       | `definePlugin` declares dependencies and the generator sorts them; a test asserts the order                    |
| An enabled name no bundled plugin provides            | The whole config file is rejected, so no work starts               | `pnpm check` knows the bundled names, so the typo fails before the deploy; the log names the rejected file     |

**Phase 0, this document.** Delivered by the pull request that carries it, documentation only: no migration, no
sandbox or Dockerfile change, nothing to screenshot. Its check is the written one above — every claim read in the
installed package or in a file here.

**Phase 1, in-repo plugins.** One pull request: the folder, `src/plugin.ts`, the generator and its `--check` in
`pnpm check`, the scaffolding command, `deployed-version` moved. Proof is
[`test/chat.test.ts`](../test/chat.test.ts) and [`test/prompt.test.ts`](../test/prompt.test.ts) unchanged in what they
assert about tools and prompt text. Cost is one generated file. Rollback is a revert.

**Phase 2, external plugins.** One pull request: the package contract, the generated imports, `plugins:` in the
config and its validation, the range check, the two-plugin test. It waits on the owner's answers about scope.
Follow Seam 2’s rollback procedure, including draining task plugins before removal.

**Phase 3, run-time plugins.** Only after phase 2 has run in production long enough to know what a plugin's failures
look like in the reports. Rollback removes the binding and the loader code; there is no migration either way.

## Open questions

For the owner; each changes what is built, so none is assumed here.

1. May a plugin add tools to the main agent's list, or only to workers'? A tool the main conversation can call is a
   tool in the routing conversation, which is meant to route and relay; worker tools run where the work is.
2. Are enabled plugins a property of the repository (the file, read per decision) or of the deployment (an
   environment variable, changed with a deploy)? The config file is the repository's, but the registry is built once
   per deployment and session.
3. May an external plugin ship its own prompt sections? Its tools come with a contract; a section writes into the
   agent's system prompt, which is the agent's own voice and the part a reviewer reads.
4. Who may add a plugin to the enabled list — anyone who may edit the file, or the owner only? A plugin is code that
   reads the session's conversations and acts with the agent's bindings.
