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

export type CommandCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function checkCommand(command: string): CommandCheck {
  if (forcePush(command)) return { ok: false, reason: "force or delete push" };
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
