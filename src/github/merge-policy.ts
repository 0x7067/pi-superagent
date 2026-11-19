/**
 * What a worker must know about merging, in DeepSeek's delivery conditions with the owner's approved departure: the
 * item merges its own ready pull request with the agent's existing GitHub account, and only when the conditions hold.
 * The merge itself is the harness's, not the worker's: it decides it from the item's rule, the proof it recorded and
 * the checks of the head commit (`mergeDecision` in `workitems.ts`), and the worker may never merge or approve.
 */
export const mergePolicy = (automatic: boolean): string =>
  automatic
    ? "Never merge a pull request yourself, and never approve on behalf of a reviewer: `gh pr merge` and `gh pr review` are refused. The harness merges this item's own ready pull request with the agent's GitHub account, once, only when the item's rule allows it, the change is proven, every check on its head commit passed, and it changes fewer than 200 lines; anything else waits for a person, and the harness tells them why. Your part ends with the verified result on the pull request marked ready for review."
    : "A person merges every PR. Never merge directly or enable auto-merge yourself.";
