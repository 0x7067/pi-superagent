# The unified language campaign

The plan for taking the unified design language and the council-approved UX decisions into the product as a
stacked series of pull requests. Decided with the owner on 2026-11-19; the evidence base lives outside the
repository (revisions, screenshots and a council review of the five shared journeys). This file records what was
decided so a later session can pick the stack up mid-flight.

## Goal

One design language across workspace, activity and setup, with the turn as the unit of reading work. Done: every
PR in the stack green on its latest commit, each changed screen carrying Before/After evidence, the product
document saying what the tokens ship.

## Decisions

- Turn envelopes apply to all history: they are a projection over stored entries; nothing stored changes.
- A turn's work collapses on completion, with every reply visible; history loads collapsed; manual opens persist
  in the tab. No next-message folding, no batched scroll animation, no display modes.
- The running status names the verb and counts whole seconds, updates in place silently, and holds while the
  socket is down. Nothing announces mid-run.
- Failure moves into the turn footer: category headline in plain words, raw provider text verbatim inside the
  disclosure. The session banner keeps connection-level failures only.
- Drafts persist per person on the server: composer text, pending quote, conversation, and attachment
  references. Attachment preparation moves from `app:/tmp` (temporary) to `app:/data/uploads` (durable).
- The reading place restores within the loaded window on reopen; a reader who had been following the tail still
  lands at the latest turn.
- PRODUCT.md's colour words say what ships: orange accents, warm paper.
- forma v2 keeps every existing role name; derived fills, the `signal.ok` pair and `focus.ring` join it. Cluster
  (b) must render pixel-equal; cluster (c) accepts the visible motion (410 ms entrances) and radius shift.
- Setup consumes the same roles, type exception kept, no flow changes, plus a load smoke check.
- Selection quoting builds on Exact's `selectionchange` (web and macOS carry rectangles; iOS selects with
  `user-select` and empty rectangles, so its affordance anchors without them; Linux has none).
- The stack lands in order and the owner merges at the end; each merge to main deploys production.

## Out of scope

Trajectory (deferred), display modes, appearance settings, the ambient composer status line, native-host changes
beyond what the contract expresses, agent prompts.

## The stack

| #   | Branch                    | On top of | Carries                                                              | Verified by                                                       |
| --- | ------------------------- | --------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| a   | `lang/copy-record`        | main      | This plan; PRODUCT.md colour words                                   | docs diff; CI check                                               |
| b   | `lang/forma-v2`           | a         | Derived fills, `signal.ok`, `focus.ring`, named scales               | app.test.contract green untouched; screenshot compare pixel-equal |
| c   | `lang/scales-in-contract` | b         | Radii, motion, focus consumed by the contract                        | suites green; Before/After shots                                  |
| d   | `lang/setup-roles`        | c         | Setup consumes the roles; smoke check                                | wrangler dev render dark+light; smoke in CI                       |
| e1  | `lang/turn-envelope`      | d         | Turn grouping, footer (duration, cost, failure), `s-turn-*` fixtures | new contract cases; phone and desk shots; rotation case           |
| e2  | `lang/running-status`     | e1        | Verb and clock at the turn tail                                      | s-stream Before/After; silent-socket case                         |
| f   | `lang/draft-persistence`  | e2        | Draft document kind, durable uploads, restore                        | reload contract cases; durable-storage size proof                 |
| g   | `lang/quote-selection`    | f         | selectionchange quoting, per-host placement                          | quote-flow cases; iOS device half named in the PR                 |

Expected CI per pull request: `check`, `test`, `app-test (1/3..3/3)`, `app-build`.
