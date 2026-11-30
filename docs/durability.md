# Durability

This document audits how fully this repository uses the durability
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) 1.6.0 offers: what the
platform guarantees, where each piece of work runs, and which eviction test proves what. The reader-facing summary is
[What survives an eviction](../README.md#what-survives-an-eviction).

Every claim about the package is checked against the installed one
(`node_modules/@earendil-works/pi-durable/README.md`, `dist/types.d.ts`, `dist/harness/scheduler.js`) or against a
file here.

## What the platform guarantees

**A task is a durable state machine.** "a durable state machine that saves a checkpoint at every step, so a restarted
process continues from the last one" (README, Concepts). A phase is the unit of that state: "There is no sleep in the
middle of a phase: a phase reruns from its top after a restart, so work after the wait goes in the next phase, and what
it needs goes in the checkpoint" (Sleeping and Waking Up). So a crash resumes the _phase_, from its last committed
checkpoint — at-least-once for whatever the phase body did after that checkpoint, and the checkpoint is what bounds the
repeat. Commits are atomic: "Reopen to recover: commits are atomic, so the store is consistent" (Errors).

**A call that was in flight when the process died.** The guarantee is not exactly-once; it is stated per kind of call.

- A model request: "A model request the host died during is a failed attempt under `settings.retry`: its partial answer
  is kept as an aborted entry, the next attempt waits for the backoff ..., and with no retry left the run ends with
  `docs["pi.live"].runFailure` reason `interrupted`" (Failures and Recovery). The request is sent again, so a
  provider may be charged twice; only the committed answer is the transcript's.
- A tool call: "Its intent is committed before `execute()` runs. If the process dies mid-call, the tool reruns on
  reopen only when it is declared `replay: "safe"`; otherwise the model gets an `interrupted` error result with the
  output committed so far" (Tools). A call that is not replay-safe is therefore at-most-once, visibly.
- A nested call (code mode, or `api.executeTool`): "Each nested call has a key ... A replay-safe caller that reruns
  after a crash and calls in the same order, or passes the same keys, gets the nested calls it already made back,
  finished or still running, instead of starting them again. A nested call the crash interrupted before its result was
  committed follows its own `replay` policy, so **a replay-safe tool with external effects still needs its own
  idempotency**" (Calling tools from tools). That sentence is the platform's own boundary between what it guarantees
  and what the caller owes.
- A submission: "A retried submission with the same `requestId` returns the existing submission instead of submitting
  twice" (Persist and Resume), and `harness.submission(id)` reacquires one after a restart. This is the exactly-once
  primitive.
- The code mode script: "The script survives a restart: it resumes where it was, without running its finished calls
  again" (Code Mode).

**Crashes that repeat are bounded.** "open counts each task a crash, eviction, or reset cut off, and a new state the
task commits starts the count over. Once the count reaches `settings.restartLimit` (default 5; `Infinity` never ends
a task for it), the task ends instead of running again" (Failures and Recovery). A host that keeps dying is a visible
ending, not silence.

**Sleeps survive, and the host is told to wake.** "With `onWake`, the Harness arms no timer for sleeps; it tells the
host what `harness.wake()` says whenever that changes ... The host keeps its alarm armed and calls `resume()` when it
fires" (Sleeping and Waking Up). A close is not a crash: "a request it stopped is sent again" (Failures and Recovery).
A storage error is fatal, and reopening is the recovery ("A storage error ends the Harness ... Nothing is retried").
The session alarm serializes writes for the workspace's single Cloudflare alarm. Workspace erasure seals the session and waits for an active alarm write before removing the alarm. Queued wakes check the seal when they reach storage.

**Documents have scopes and versions.** `defineDoc` takes `scope` (session, conversation, or a task's), `version`,
`history`, `fork`, and `checkpointWhen`: "required: true stores this change as a complete base, bounding replay"
(Your Own State). A commit can be shown before it is stored only where the value is cheap to lose — "A crash loses what
was not stored yet, so derive nothing durable from such a value outside a commit that reads it".

## Where this repository runs work

| Where                         | Durable?                                                                                                                                                                                                  | What a crash there costs                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A person's prompt turn (chat) | The turn is pi-durable's built-in `pi.generation` task, in the chat's or the main conversation; the command carries the client's `requestId` (`src/session.ts`, `src/protocol.ts`)                        | The request is retried and the answer written once; a client that resends the same frame is deduped by the request id.       |
| A subagent's run              | `app.subagent-run` (deliver/report), `app.subagent-anchor`, `app.subagent-progress-flush` (`src/subagents.ts`); the child's turn is its conversation's generation                                         | The run resumes at its report; the result reaches the main agent once, by request id.                                        |
| A scheduled delivery          | `app.deliver-scheduled-instruction` (wait/mark/deliver): a durable sleep, then a submission under the schedule's id                                                                                       | The delivery is submitted once and answered once; `app.schedule-deliveries` is the record of what is running.                |
| The session's supervisor wake | `app.session-supervisor` (a sleep, then a look in code) and its reports                                                                                                                                   | The look resumes on its schedule; a fact a person must decide on is said once per request id.                                |
| A fork                        | A commit creating the fork and recording its request, then a submission under the same request ID (`src/fork.ts`)                                                                                         | Resending one draft with the same direction returns its branch. A new draft or different direction starts a distinct branch. |
| Deleting a conversation       | Through the object's own pending list before the harness opens (pi-durable's `removeConversationsBeforeOpen`, called from `src/session.ts`)                                                               | A deletion that raced a write is refused and reported, not half-done.                                                        |
| A tool call                   | Each call is its own `pi.tool` task; `bash` is declared `replay: "safe"` and keyed by the call (`src/coding.ts`, `src/sandbox/env.ts`), so a rerun reattaches to the command the sandbox is still running | Nimbus sandboxes reattach through `SandboxRuns`; without it the model is told the call was interrupted.                      |
| The session's own open        | Not a task: `Session.#initialize` recovers, reconfigures and retires the work items an earlier version left through ordinary commits, then arms the alarm before `resume()` (`src/session.ts`)            | A crash during open leaves the object to be started again; every step there is an idempotent commit.                         |

What a tool call writes outside the host, such as a push, is not exactly-once: a `bash` call cut off by an eviction is
reattached to the command the sandbox still runs, keyed by the call, so its output is read instead of the command
running twice, and a call that cannot be reattached is reported to the model as interrupted.

A session that ran work items before they left the core still holds their tasks: `src/retired-work.ts` aborts every
live one as the session opens, so pi-durable settles it `orphaned` instead of leaving it blocked on its missing
definition, and `test/recovery.test.ts` "opens a session whose work items were in flight, and retires them" proves
the session opens without errors.

## What the tests prove

Every test injects the fault at a phase boundary and then reads what the _next_ host made of the durable state.

| Test                                                                                                                  | Boundary the host dies at                                                    | Invariant it asserts                                                                                                                                                                       | Today  |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `test/eviction.test.ts` "resumes a model call it cut off"                                                             | the commit that would have recorded the model's answer                       | the request is retried, the submission settles `done`, and the transcript holds one user entry and one answer                                                                              | passes |
| `test/eviction.test.ts` "delivers a scheduled instruction once"                                                       | the answer's commit, then the commit that would have ended the delivery task | one instruction submitted, one answer, the delivery record cleared                                                                                                                         | passes |
| `test/subagents.test.ts` "reports a subagent's result once when the evicted host left the report sent but unrecorded" | the commit that would have ended the subagent's run                          | the main agent reads one result, the subagent records one                                                                                                                                  | passes |
| `test/recovery.test.ts` (session recovery)                                                                            | a real `evictDurableObject`, woken by the alarm                              | the interrupted submission settles with a reason instead of staying lost; a scheduled delivery is re-armed and submitted from the alarm; the supervisor keeps its cadence across evictions | passes |

**What is not proven here.** The fault injection is the harness's own storage-failure path — the documented
crash-and-reopen — not a platform eviction of the model request itself; only `test/recovery.test.ts` evicts real
Durable Objects. GitHub and the sandboxes are fakes, and no test here runs a real sandbox or reads a real repository. A resumed Session also gives a
seeded conversation the deployment's own model, which is why the real-eviction test can assert that a message is never
lost but not what it is answered with; the answer a retried model call carries is proven at the harness level.
