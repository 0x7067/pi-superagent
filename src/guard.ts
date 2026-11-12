import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";

/** Commands an unattended worker must never run. A denylist safety net; the sandbox is the boundary. */
const DENY: ReadonlyArray<readonly [RegExp, string]> = [
  [/\brm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(\/|~|\$HOME)(\s|$)/i, "recursive delete of / or home"],
  [/\bsudo\b/, "sudo"],
  // The harness pushes the branch itself, with a token no model-written command receives.
  [/\bgit\s+push\b/, "git push (the harness pushes your commits)"],
  [/\b(curl|wget)\b[^\n|]*\|\s*(ba|z)?sh\b/, "pipe remote script to shell"],
  [/\bmkfs\b|\bdd\s+if=/, "disk write"],
  [/(~|\$HOME)\/\.(ssh|aws|config\/gh)\b|\bid_rsa\b/, "credential access"],
  [/\bgh\s+(repo\s+delete|secret|auth\s+token)\b/, "dangerous gh command"],
  // gh is signed in through the environment; a command has no reason to read the token itself.
  [/\b(GH|GITHUB)_TOKEN\b|\bprintenv\b/, "credential access"],
];

export type CommandCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function checkCommand(command: string): CommandCheck {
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
