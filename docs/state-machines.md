# The state machines

Every stateful thing this system runs, in one list: what its states are, where each lives, how a transition is
written, and the decision taken for it. Read this before adding a state or a field that behaves like one; a new
state or edge is a change to a machine here, and the machines are the product's promises — what waits for a person,
what is running, what ended — so an accidental or impossible state is a bug a person sees (a row that lies), a
developer ships (a branch nobody wrote), or an agent repeats (a claim the session no longer holds).

Three rules hold for every machine:

- **One writer.** A machine's transitions are written in one place — a function, a phase handler, or a transition
  table — never as scattered assignments that each encode a piece of the machine.
- **Discriminated unions, not flag bags.** A state is one member of a union (a `phase`, a `kind`, a `state`
  literal), so an impossible combination cannot be constructed; a `Record` over the union forces every surface that
  renders or moves the machine to say what the new member means (compile-time exhaustiveness).
- **The display reads a projection, not the flags.** What a person or the main agent is shown is derived —
  `workStage` for work items — from the state, so no surface can render a combination the machine never held.

No state-machine library is used. A discriminated union plus one writer plus an exhaustive `Record` is the whole
mechanism; anything more would add a concept the philosophy (PHILOSOPHY.md) asks us not to need.

## The work item status machine

The one machine with many writers across many flows, and the one a person watches: every work item row, Needs you
card, state comment and main-agent claim is this machine.

- **States**: `queued`, `running`, `done`, `needs-human`, `failed`, `closed`
  (`WorkStatus`, src/protocol.ts), refined — but never contradicted — by the item's fields: `pending` (requests
  waiting), `active` (the request a run holds), `resting` (where an at-rest item goes back to), `held`/`holds`
  (a person asked to wait), `wait`/`waitingOn` (what a person is waited on), `prReady`/`prUrl` (a pull request
  ready for review), `stopped` (a person ended it), `error`, `merged`.
- **Transitions**: declared once in `WORK_STATUS_MOVES` (src/protocol.ts) and written only through
  `moveWorkStatus(item, to, writer)` (src/workitems.ts), which allows exactly those edges, treats re-writing the
  current status as a no-op, and fails at the write — naming the writer — on an edge outside the machine. A test
  freezes the edges (test/work-status.test.ts): every edge the flows make, and no edge none makes.
- **Birth**: an item is constructed `queued` (in `openItem` and the fork path), which is creation, not a move.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: a worker takes it
    running --> done: the worker's answer rests it ready
    running --> needs-human: a question, a stop, an unproven head
    running --> failed: the worker gave up
    running --> closed: dropped, or its issue or pull request closed
    running --> queued: held, requeued, stopped with requests waiting
    done --> needs-human: the round limit, an unproven head
    done --> queued: a person's message
    needs-human --> queued: a person's answer
    needs-human --> done: the watch proves the head its checks unsettled
    failed --> queued: a person's message
    queued --> needs-human: the fix-round limit
    done --> closed: its pull request closed or merged
    needs-human --> closed
    failed --> closed
    closed --> queued: a message on its threads reopens it
    closed --> [*]
```

- **Display**: `workStage` (src/protocol.ts) projects the status (plus `prReady`) to the stage the app and the main
  agent read — `queued`, `running`, `answer`, `review`, `finished`, `failed`, `closed` — and `waitsForPerson`
  says whether a person is waited on. The app's row marks, phrases and ordering (`app/app.ts`) are switches and
  `Record`s over that stage, so a new stage fails to compile until every surface answers it.

### Decision

Made explicit (this change): the machine's edges were true but implicit — seventeen write sites across
src/workitems.ts and src/supervisor.ts each knew their own move, and nothing said which moves the system as a whole
allows. Now the edges are data beside the states, every write goes through one function that names its writer, and
the machine is frozen by a test. Behavior is unchanged: the table is exactly the set of moves the flows made.

## The other machines

| Machine             | States                                                                                                                                       | Where                                                                    | How a transition is written                                                                                                             | Decision                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Work item run       | `take` → `ack`/`prepare` → `run` → `publish` → `evidence` → `checks` → `reply` → `deliver`/`watch` → `report`/`state`/`incomplete`/`release` | `RunState`, src/workitems.ts                                             | Each phase handler returns the next checkpoint; pi-durable stores and resumes it                                                        | Already explicit. The phase union is the machine; leave the framework to own resumption                                                          |
| Subagent            | `queued` → `running` → `done` \| `failed` \| `stopped`                                                                                       | `SubagentState` + `next()`, src/subagents.ts                             | One `next()` that returns the record in its new state with nothing kept from the old                                                    | Already explicit — the single-writer pattern `moveWorkStatus` follows                                                                            |
| Schedule delivery   | `wait` → `mark` → `deliver`                                                                                                                  | `DeliveryState`, src/schedule.ts                                         | Phase handlers as above                                                                                                                 | Already explicit                                                                                                                                 |
| Ack delivery        | `claim` → `post`                                                                                                                             | `DeliveryState`, src/workitems.ts                                        | Phase handlers as above                                                                                                                 | Already explicit                                                                                                                                 |
| Report flush        | `wait` → `take` → `send`                                                                                                                     | `FlushState`, src/subagents.ts                                           | Phase handlers as above                                                                                                                 | Already explicit                                                                                                                                 |
| Sandbox run         | `running` → `done` \| `lost`, or `unknown`                                                                                                   | `SandboxRunState`, src/sandbox/port.ts; `fileRuns`, src/sandbox/runs.ts  | Derived, from files the run writes in the sandbox (`pid`, `exit`, `started`): the files are the state, so a restart reads what survived | By design file-encoded: the sandbox, not the Worker, holds the truth; no stored duplicate                                                        |
| Sandbox assignment  | active ↔ `historical`                                                                                                                        | `SandboxAssignment`, src/subagents.ts                                    | One boolean, set when a conversation's sandbox is released                                                                              | Left a flag: one field, one meaning, one writer; a union would force a versioned migration of stored records for nothing a person or agent reads |
| Client connection   | `connecting` → `open` → `lost` (retry) \| `failed`; `open` counts `failures`, and `heard` gates whether an open socket has spoken            | `Connection`, app/app.ts                                                 | The socket's own events move it; `heard`/`failures` refine it for retry and the lost banner                                             | Already explicit where it has more than one writer; the refiners are documented at the field                                                     |
| Conversation, live  | run/stream/tools/compactions of one conversation                                                                                             | `ConversationSnapshot` (`live`, `tools`, …), src/client/session-state.ts | A pure projection of pi-durable's `LiveState` docs; the client never mutates it                                                         | Not a machine of its own: it is the view of the server's run machine                                                                             |
| Tool step display   | `waiting` → `running` → `completed` \| `failed` \| `missing`                                                                                 | `ToolDisplayStatus`, src/client/transcript-rows.ts                       | Mapped from the run's tool slots by one function, with a `Record` label for every state                                                 | Already explicit                                                                                                                                 |
| Command outbox      | pending → acknowledged \| cancelled \| replayed                                                                                              | `CommandOutbox`, src/client/command-outbox.ts                            | One keyed queue; delivery is the server's durable request id                                                                            | Not a machine to model: a map with a lifecycle shorter than a reconnect                                                                          |
| Admission candidate | pending → decided (allowed or not)                                                                                                           | `admissions[id].decision?`, src/workitems.ts                             | The admission run writes the judgment once                                                                                              | Left implicit: an optional field written by one task, read as present/absent; no second writer exists                                            |
| pi-durable task     | `pending`/`running`/`sleeping`/`terminal`/…                                                                                                  | the framework's `TaskGraphNode.state`                                    | The framework owns it; this system reads                                                                                                | External: read, never written here                                                                                                               |
| GitHub pull request | open/draft/merged/closed, checks pending/success/failure                                                                                     | `github/client.ts` types                                                 | GitHub owns it                                                                                                                          | External data, read-only here                                                                                                                    |

## Adding a state or an edge

1. Add the member to the union (`WORK_STATUSES`, a `phase` union, …). The `Record`s and switches over it fail to
   compile until every surface — moves, display, words — answers it.
2. For the work item machine: add the edge to `WORK_STATUS_MOVES`, write it through `moveWorkStatus` with a writer
   name, and extend the frozen-edge test. The pull request says which flow owns the new edge.
3. A field that changes what a state means (as `prReady` refines `done`) is an attribute of the existing state, not
   a new state, while every reader of the state still treats the field the same way; the moment readers disagree,
   it has become a state and belongs in the machine.
