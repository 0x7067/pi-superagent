import { defineExtension, hook, type HookApi, ToolTask } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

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

/**
 * The one forced push a work item's worker may make: its reviewer-credit rewrite of `branch`, its own, leased against
 * `sha`, the exact commit the remote branch must still be at. `check` looks at what the push would send, before it
 * runs: why it may not go, or `undefined` when it may.
 */
export type Lease = {
  readonly branch: string;
  readonly sha: string;
  readonly check?: () => Promise<string | undefined>;
};

/** Whether one word after `git push` forces, deletes, mirrors or prunes: options, clusters and refspecs. */
function rewritesRemote(word: string): boolean {
  if (/^--(force|mirror|delete|prune)/.test(word)) return true;
  if (/^-[a-zA-Z]+$/.test(word)) return /[fd]/i.test(word);
  // `+src:dst` forces, `:dst` deletes.
  return word.startsWith("+") || word.startsWith(":");
}

/**
 * Whether the words after `git push` are exactly the leased push of `lease`: `--force-with-lease=<branch>:<sha>`,
 * `origin` and `<branch>`, in any order, and nothing else.
 */
const leasedPush = (args: readonly string[], lease: Lease | undefined): boolean =>
  lease !== undefined &&
  /^[0-9a-f]{40}$/.test(lease.sha) &&
  args.length === 3 &&
  [`--force-with-lease=${lease.branch}:${lease.sha}`, "origin", lease.branch].every((word) =>
    args.includes(word),
  );

/**
 * Whether the command pushes with force or deletes a remote ref, wherever `git` stands and however it is quoted. Only
 * the push `lease` allows, if any, gets through.
 */
function forcePush(command: string, lease: Lease | undefined): boolean {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment
      .split(/\s+/)
      .filter((word) => word !== "")
      .map(unquote);
    for (let at = words.indexOf("git"); at !== -1; at = words.indexOf("git", at + 1)) {
      let next = at + 1;
      while (words[next]?.startsWith("-") === true)
        next += GIT_VALUE_OPTIONS.has(words[next]!) ? 2 : 1;
      if (words[next] !== "push") continue;
      const args = words.slice(next + 1);
      if (args.some(rewritesRemote) && !leasedPush(args, lease)) return true;
    }
  }
  return false;
}

export type CommandCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Checks a command against the denylist. `lease` lets through the one forced push it names. */
export function checkCommand(command: string, lease?: Lease): CommandCheck {
  if (forcePush(command, lease)) return { ok: false, reason: "force or delete push" };
  for (const [pattern, reason] of DENY) {
    if (pattern.test(command)) return { ok: false, reason };
  }
  return { ok: true };
}

/**
 * A hook that blocks denied `bash` calls before they run; the model sees the reason as the call's result. `lease`
 * finds, for the calling conversation, the one forced push it may make now, if any.
 */
export const guardHook = (lease?: (api: HookApi, context: Context) => Promise<Lease | undefined>) =>
  hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      if (call.name !== "bash") return undefined;
      const command = call.arguments.command;
      // A throw blocks too, so a malformed call never reaches the shell.
      if (typeof command !== "string") return { block: "superagent guard: no command" };
      const given = await lease?.(api, context);
      const check = checkCommand(command, given);
      if (!check.ok) return { block: `superagent guard: ${check.reason}` };
      // The command passes only by its lease: what it would push is checked before it runs.
      if (given?.check !== undefined && !checkCommand(command).ok) {
        const refused = await given.check();
        if (refused !== undefined) return { block: `superagent guard: ${refused}` };
      }
      return undefined;
    },
  });

/** The guard of subagents, which may never force-push. */
export const guardExtension = defineExtension({ name: "guard", hooks: [guardHook()] });
