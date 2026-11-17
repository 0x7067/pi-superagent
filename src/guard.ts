import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";

/** Commands an unattended worker must never run. A denylist safety net; the sandbox is the boundary. */
const DENY: ReadonlyArray<readonly [RegExp, string]> = [
  [/\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$)/i, "recursive delete of / or home"],
  [/\bsudo\b/, "sudo"],
  [/\b(curl|wget)\b[^\n|]*\|\s*(ba|z)?sh\b/, "pipe remote script to shell"],
  [/\bmkfs\b|\bdd\s+if=/, "disk write"],
  [/(~|\$HOME)\/\.(ssh|aws|config\/gh)\b|\bid_rsa\b/, "credential access"],
  [/\bgh\s+(repo\s+delete|secret|auth\s+token)\b/, "dangerous gh command"],
  // gh is signed in through the environment; a command has no reason to read the token itself.
  [/\b(GH|GITHUB)_TOKEN\b|\bprintenv\b/, "credential access"],
];

/** Global git options that take a value in the next word. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const unquote = (word: string): string => word.replace(/['"]/g, "");

/** Whether one word after `git push` forces, deletes, mirrors or prunes: options, clusters and refspecs. */
function rewritesRemote(word: string): boolean {
  if (/^--(force|mirror|delete|prune)/.test(word)) return true;
  if (/^-[a-zA-Z]+$/.test(word)) return /[fd]/i.test(word);
  // `+src:dst` forces, `:dst` deletes.
  return word.startsWith("+") || word.startsWith(":");
}

/** Whether the command pushes with force or deletes a remote ref, wherever `git` stands and however it is quoted. */
function forcePush(command: string): boolean {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment
      .split(/\s+/)
      .filter((word) => word !== "")
      .map(unquote);
    for (let at = words.indexOf("git"); at !== -1; at = words.indexOf("git", at + 1)) {
      let next = at + 1;
      while (words[next]?.startsWith("-") === true)
        next += GIT_VALUE_OPTIONS.has(words[next]!) ? 2 : 1;
      if (words[next] === "push" && words.slice(next + 1).some(rewritesRemote)) return true;
    }
  }
  return false;
}

/** Words that may stand before a command without being it: variable assignments and command wrappers. */
const PREFIX_WORDS = new Set(["env", "command", "exec", "time", "nohup"]);

/** The words of each simple command in a command line, quotes removed, from the command's own name on. */
function commands(command: string): string[][] {
  return command.split(/&&|\|\||[;|\n]/).map((segment) => {
    const words = segment
      .split(/\s+/)
      .filter((word) => word !== "")
      .map(unquote);
    let start = 0;
    while (start < words.length && (PREFIX_WORDS.has(words[start]!) || /^\w+=/.test(words[start]!)))
      start++;
    return words.slice(start);
  });
}

/** `gh pr` subcommands that open, change or close a pull request. */
const PULL_WRITES = new Set(["create", "new", "edit", "close", "reopen", "merge", "ready"]);
/** A REST path to pull requests, one pull request, or its merge. */
const PULL_PATH = /(^|\/)pulls(\/\d+(\/merge)?)?\/?(\?|$)/;
/** GraphQL mutations that open, change or close a pull request. */
const PULL_MUTATION =
  /\b(createPullRequest|updatePullRequest|closePullRequest|reopenPullRequest|mergePullRequest|markPullRequestReadyForReview|convertPullRequestToDraft|enablePullRequestAutoMerge)\b/;
/** `gh api` options that send fields, which make its default method POST. */
const API_FIELDS = /^(-[fF]|--field|--raw-field|--input)(=|$)/;

/**
 * Whether the command opens, edits, closes, reopens, merges or readies a pull request through gh, its REST API or its
 * GraphQL API. The harness owns the item's pull request; reading one, or commenting on it, stays allowed.
 */
function changesPullRequest(command: string): boolean {
  return commands(command).some((words) => {
    if (words[0] === undefined || !/(^|\/)gh$/.test(words[0])) return false;
    if (words[1] === "pr") return PULL_WRITES.has(words[2] ?? "");
    if (words[1] !== "api") return false;
    const rest = words.slice(2);
    if (rest.includes("graphql")) return PULL_MUTATION.test(rest.join(" "));
    if (!rest.some((word) => PULL_PATH.test(word))) return false;
    const flag = rest.findIndex((word) => /^(-X|--method)(=|$)/.test(word) || /^-X\w/.test(word));
    if (flag === -1) return rest.some((word) => API_FIELDS.test(word));
    const given = rest[flag]!;
    const method = /^(-X|--method)$/.test(given)
      ? rest[flag + 1]
      : given.replace(/^(-X|--method=)/, "");
    return (method ?? "").toUpperCase() !== "GET";
  });
}

export type CommandCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function checkCommand(command: string): CommandCheck {
  if (forcePush(command)) return { ok: false, reason: "force or delete push" };
  if (changesPullRequest(command)) {
    return { ok: false, reason: "the harness owns the pull request: push your branch instead" };
  }
  for (const [pattern, reason] of DENY) {
    if (pattern.test(command)) return { ok: false, reason };
  }
  return { ok: true };
}

/** Blocks denied `bash` calls before they run; the model sees the reason as the call's result. */
export const guardExtension = defineExtension({
  name: "guard",
  hooks: [
    hook(ToolTask, {
      beforeTool: (call) => {
        if (call.name !== "bash") return undefined;
        const command = call.arguments.command;
        // A throw blocks too, so a malformed call never reaches the shell.
        if (typeof command !== "string") return { block: "superagent guard: no command" };
        const check = checkCommand(command);
        return check.ok ? undefined : { block: `superagent guard: ${check.reason}` };
      },
    }),
  ],
});
