# Code Mode overlap between a turn and a skill workflow

## Cause

Code Mode copies the conversation's store when a script starts and writes back the keys the script stored when it
ends, with no conflict check. A skill workflow and the model's own Code Mode call in a turn share that store and are
not ordered, so when both store the same key while their runs overlap, the later write overwrites the earlier one.

## How likely it is

All four conditions have to hold at once:

1. The bot has a routine or trigger with a `workflow`, and the workflow uses `store()`.
2. A person, or another input, starts a turn on the same bot whose model writes a Code Mode script.
3. That script `store()`s **the same key** the workflow keeps. Usually that happens only when the model was asked to
   read or reset the workflow's state.
4. The two scripts overlap in time: the second starts before the first ends. A workflow only reads and usually runs
   for seconds.

Two workflows of one bot cannot collide, because they already run one at a time. A key that only one side writes is
never lost: writes are per key. In practice this needs a person to change a workflow's state by hand in the same few
seconds the workflow runs. The cost is one lost update to that key, which the next run usually rewrites.

## What pi-durable offers

Nothing in 1.6.0 or on upstream `main` (`69a6993`, 46 commits past `v1.6.0`) closes this:

- `CodemodeStoreDoc` is per conversation. The start commit copies it
  ([codemode.ts L410](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/src/codemode/codemode.ts#L410)),
  and the completing commit writes key by key without versions or preconditions
  ([L565-L575](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/src/codemode/codemode.ts#L565-L575)).
- A `beforeTool` gate can sleep only on a time or signals
  ([`GateSleep`](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/src/harness/types.ts#L1181)), and
  its `HookApi` cannot commit. A tool wrapper may not park
  ([parks.ts L32](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/src/harness/parks.ts#L32)).
- The only unreleased durable change is [`32c71a6`](https://github.com/earendil-works/pi/commit/32c71a6d4), which
  tags unions. No upstream issue covers store conflicts.

The same blind write also affects two of the model's own `codemode` calls in one round, since the tool sets no
`executionMode`. That makes it a pi-durable concern, not just this repository's.

## Recommendation

Leave it as is: the gap is rare, and the loss is small and self-healing. Don't add a lock here.

A working local ordering was built and tested, then reverted under the owner's scope cut. It is commit `1508746` on
`review/codemode`, reverted by `01beada`. It wraps `codemode` and waits on running workflows, about 55 lines with an
in-`execute` wait. Its test failed on the old code and passed with the fix. Reuse it only if the gap ever shows up in
practice.

The right fix is upstream: conflict-checked writes in `CodemodeStoreDoc`. Record the version of each key a script
`load()`s, and at completion refuse the writes with a retryable error if any of those keys changed. That fixes every
writer with no waiting. Filing it is an outside message and waits on the owner. Draft:

> **pi-durable: overlapping code mode calls of one conversation lose `store()` updates.** `CodemodeStoreDoc` is copied
> into a call's start data (`codemode.ts` L410 at v1.6.0) and written back key by key at completion (L565–575) without
> checking whether the keys the script read changed meanwhile. Two calls that overlap (parallel `codemode` calls in a
> round, or a host-run script beside a model's call) both start from the same values, and the later completion
> overwrites the earlier one. Repro: two calls each running `const n = (load('n') ?? 0) + 1; await tools.slow();
> store('n', n);` leave `n` at 1. Proposal: record the version of each `load()`ed key in the start data, and in the
> completing commit refuse the writes with an error result when one changed. Blind writes to unread keys stay
> last-writer-wins.
