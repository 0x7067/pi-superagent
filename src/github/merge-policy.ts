/**
 * What a worker must know about merging, in DeepSeek's delivery conditions with the owner's approved departure: the
 * item merges its own ready pull request with the agent's existing GitHub account, and only when the conditions hold.
 * A worker's answer never decides that merge: it proves its change and ends with its verdict, and the lifecycle decides
 * from the rule in the file, the proof the item recorded and the checks.
 * The merge itself is the harness's, not the worker's: it decides it from the item's rule, the proof it recorded and
 * the checks of the head commit (`mergeDecision` in `workitems.ts`), and the worker may never merge or approve. The
 * owner removed the size rule deliberately: the change's size, its file count and its line count decide nothing, and a
 * proven change whose checks passed merges itself however large it is.
 */
export const mergePolicy = (automatic: boolean): string =>
  automatic
    ? "Never merge a pull request yourself, and never approve on behalf of a reviewer: `gh pr merge` and `gh pr review` are refused. The harness merges this item's own ready pull request with the agent's GitHub account, once, only when the item's rule allows it, the change is proven, and every check on its head commit passed; the size of the change decides nothing, and anything else waits for a person, with the harness telling them why. Nothing you write decides that merge: prove your change and end with your verdict, and the item's lifecycle decides from the rule in the file, the proof you recorded and the checks, so a proven, green change merges itself whether or not it changes what a person sees. Your part ends with the verified result on the pull request marked ready for review."
    : "A person merges every PR. Never merge directly or enable auto-merge yourself.";
