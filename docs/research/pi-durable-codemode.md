# Code Mode in pi-superagent

Research date: 2026-11-18. Checked against pi-superagent [`5f22d15`][superagent] and its pinned Pi Durable release,
[`1.5.2`][durable].

## Answer

**Pi Durable already supports Code Mode on Cloudflare. Make it the default way to call ordinary tools, not a
replacement for the tool implementations.** Keep direct calls where they control the run or give the person a
link to work in progress. Start with the coding workers, where several reads, shell steps, and output filtering
can fit into one model turn.

The [Pi CLI documentation][cli] describes how scripts work, but `codemode.mode: "only"` is a CLI setting. Pi
Durable uses [`createCodemodeExtension({ sandbox })`][durable] and `modelTools`. The conversation's `tools` and
extensions still decide what it can do; `modelTools` only decides what the model can call directly. For a worker
you can offer the model `codemode` (plus exceptions), while leaving `read`, `write`, `edit`, and `bash` available
as `tools.*` inside scripts. Scripts can search and describe the rest of their allowed tools instead of getting
every declaration upfront. Durable accepts `{ code: "…" }`; providers with the matching grammar can take raw
JavaScript. Durable's structured `bash` result uses `exitCode`, rather than the CLI's `exit_code`.

The [separate `0x7067/pi-durable` desktop app][desktop] also uses something called Code Mode (`exec`/`wait` via
`@howaboua/pi-durable-code` at the inspected revision). That is a different integration. pi-superagent depends
on [`@earendil-works/pi-durable`][pin] and can use the upstream extension.

## Where it runs

```text
Model → codemode → Session Durable Object → QuickJS in a separate Cloudflare Worker
                        ↑                          │
                        └──── nested tool RPC ─────┘
                             ↓
                   Existing Durable ToolTasks
                             ↓
              Nimbus / Linux for coding operations
```

Use `RemoteCodemodeSandbox` from `@earendil-works/pi-codemode/portable` on the session side and export
`CodemodeSandboxDurableObject` from `@earendil-works/pi-codemode/cloudflare` in the sandbox Worker. The VM needs
no repository or service credentials, file system, or network, and cannot invoke tools the conversation lacks.
It calls back into the session for each permitted tool; existing validation, hooks, and task replay policies
still apply. Pi's [Cloudflare example][cf-example] uses a cross-Worker Durable Object binding. Pi explicitly
[recommends the separate Worker][cf-runtime]: QuickJS can block the session when inline, and Pi observed the same
blocking in a Dynamic Worker loaded by that session. Use the existing separately deployed sandbox Worker as the
host for the new class, subject to a build and runtime check of its Vite pipeline. The new class needs to be
declared there, bound from `Session` in both production and `verify`, and deployed before the agent references
it. A separate Code Mode Worker is a fallback if co-location affects Nimbus or Linux execution.

The [Durable extension][durable] journals delivered results and replays the script deterministically after a
restart, reattaching to existing nested tasks rather than repeating completed calls. An interrupted child obeys
its own replay policy; this is not exactly-once delivery for external writes, and a failed script cannot undo
an effect it already made. A VM or extension fingerprint change or expired deadline can prevent replay. Keep
[`restartSafeBash`][coding] and the existing sandbox command identifiers. Set a supervised script time budget,
keep the remote interrupt/memory caps, and start with `models: false` so the migration adds no model privileges.

## What moves, what stays direct

| Conversation                               | Move behind Code Mode                                                                                                                 | Keep direct initially                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Work-item workers and background subagents | `read`, `edit`, `write`, and the existing sandbox `bash`                                                                              | Work-item lifecycle, questions, and reporting tools. Leave role prompts and guard hooks in force. |
| Main conversation                          | Read-only lookups, such as version and fetching/reading information. Migrate more only after checking observability and side effects. | `nothing_to_report`, admission calls, and calls that visibly start or route work.                 |
| Internal history lookup                    | Nothing initially: its child already has one purpose-built tool.                                                                      | [`search_conversations`][search] in that child.                                                   |

- **Silent schedules are a concrete exception.** [`nothing_to_report`][quiet] returns `control.terminate` to stop
  the run without another model response. Durable intentionally [does not return `control` from nested calls][tool].
  Keep this tool direct and alone in its round. This is a correctness rule, not a prompt preference.
- **Admission must remain read-only.** The [admission hook][admit] allows four named tools and currently blocks
  `codemode` at the outer call. Keep direct admission while applying the migration. If admission eventually moves
  behind scripts, keep the same nested allowlist and test that prohibited operations never execute.
- **Visibility needs an explicit decision.** Durable shows live nested calls in `pi.live.nestedTools`; the
  client currently [reads `pi.live.tools`][live] and transcript tool results. For example, [`subagent_spawn`][spawn]
  sets `details.conversationId` so the UI can open the spawned work. Moving it behind a script changes where
  these details appear. Preserve those direct calls until the activity view can show the links and progress.
- **Do not migrate only new conversations.** The root, work items, and subagents have different stored settings
  and explicit tool lists ([root][chat], [worker][worker], [subagent][spawn]). Session startup [refreshes the
  root's tool selection and older worker models][reopen], not every worker's tool selection. Include an
  idempotent migration for existing conversations. Keep per-role tool permissions and update prompts that
  currently name the direct calling convention.

## What was exercised

A disposable two-Worker Wrangler 4.159.0 run used the installed `1.5.2` packages, a SQLite-backed `Harness`,
`createCodemodeExtension`, and a scripted model. The model was offered only `codemode`. A script got `ONE` and
`TWO` from two parallel nested calls, while a third was blocked by a `ToolTask.beforeTool` hook and never reached
the implementation. `fetch`, `process`, and `require` were all `undefined` in the VM. The scripted model saw
only the outer `codemode` result. A nested tool returned `control.terminate`, and the model still received its
next request, confirming the silent-schedule exception.

This verifies the published Cloudflare adapter and Durable tool seam locally. It did not deploy pi-superagent or
change its behavior. The application rollout should prove the Vite/Worker build, real model use of `tools.*`,
existing worker recovery after eviction midway through a script, unchanged guards and silent schedules, and
whether nested activity is useful in the web UI. Compare provider turns and token usage on the same tasks before
claiming savings: moving tool output out of context can help, but a script adds its own source and discovery cost.

[superagent]: https://github.com/0x7067/pi-superagent/tree/5f22d15177bd9e5641a7104bdd06396e524c08a7
[durable]: https://github.com/earendil-works/pi/blob/v1.5.2/packages/durable/README.md#code-mode
[cli]: https://docs.pi.dev/latest/codemode
[desktop]: https://github.com/0x7067/pi-durable/blob/fe3bf36b347a86f961a46292825dcee6cf88406d/server/src/host.ts#L158-L169
[pin]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/package.json#L32-L37
[cf-example]: https://github.com/earendil-works/pi/tree/v1.5.2/packages/codemode/examples/cloudflare
[cf-runtime]: https://github.com/earendil-works/pi/blob/v1.5.2/packages/codemode/README.md#usage-on-cloudflare-workers
[coding]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/subagents.ts#L210-L242
[search]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/search.ts#L141-L165
[quiet]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/tools.ts#L276-L320
[tool]: https://github.com/earendil-works/pi/blob/v1.5.2/packages/durable/src/harness/tool.ts
[admit]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/workitems.ts#L6645-L6667
[live]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/client/session-state.ts#L253-L278
[spawn]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/subagents.ts#L617-L685
[chat]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/chat.ts#L207-L287
[worker]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/workitems.ts#L4478-L4481
[reopen]: https://github.com/0x7067/pi-superagent/blob/5f22d15177bd9e5641a7104bdd06396e524c08a7/src/session.ts#L293-L319
