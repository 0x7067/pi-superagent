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

/** Whether a push's words force, delete, mirror or prune, wherever `git` stands among them. */
function pushesWithForce(words: readonly string[]): boolean {
  for (let at = words.indexOf("git"); at !== -1; at = words.indexOf("git", at + 1)) {
    let next = at + 1;
    while (words[next]?.startsWith("-") === true)
      next += GIT_VALUE_OPTIONS.has(words[next]!) ? 2 : 1;
    if (words[next] === "push" && words.slice(next + 1).some(rewritesRemote)) return true;
  }
  return false;
}

/**
 * The first check, kept from before the shell lexer: the line split at `&&`, `||`, `;`, `|` and newlines wherever
 * they stand, even inside quotes, and words split at spaces with quotes and substitution marks taken off. It catches a
 * push hidden in a quoted script (`sh -c 'git push -f'`) and does not depend on the lexer being right.
 */
const roughForcePush = (line: string): boolean =>
  line.split(/&&|\|\||[;|\n]/).some((segment) =>
    pushesWithForce(
      segment
        .split(/\s+/)
        .filter((word) => word !== "")
        .map((word) => unquote(word).replace(/^[$({`]+|[)}`]+$/g, "")),
    ),
  );

/**
 * A shell line lexed as the shell reads it: words with their quotes and escapes resolved, simple commands split only at
 * operators outside quotes (`&&`, `||`, `;`, `&`, newlines, `|`, `|&`), and redirections (`2>&1`, `>file`,
 * `2> /dev/null`, `&>log`) dropped. `unclear` marks what the lexer does not follow: command substitution, backticks,
 * groups, subshells, here-documents and unterminated quotes.
 */
type Lexed = { commands: string[][]; operators: string[]; unclear: boolean };

function lex(line: string): Lexed {
  const commands: string[][] = [[]];
  const operators: string[] = [];
  let unclear = false;
  let word: string | undefined;
  const end = () => {
    if (word !== undefined) commands.at(-1)!.push(word);
    word = undefined;
  };
  const separate = (operator: string) => {
    end();
    operators.push(operator);
    commands.push([]);
  };
  /** Skips a redirection's target: the rest of its word, or the next word. */
  const target = (at: number): number => {
    while (line[at] === " " || line[at] === "\t") at++;
    while (at < line.length && !/[\s;&|<>]/.test(line[at]!)) at++;
    return at;
  };
  let at = 0;
  while (at < line.length) {
    const char = line[at]!;
    const two = line.slice(at, at + 2);
    if (char === "'") {
      const close = line.indexOf("'", at + 1);
      if (close === -1) return { commands, operators, unclear: true };
      word = (word ?? "") + line.slice(at + 1, close);
      at = close + 1;
    } else if (char === '"') {
      let text = "";
      at++;
      while (at < line.length && line[at] !== '"') {
        if (line[at] === "\\" && at + 1 < line.length) at++;
        else if (line[at] === "`" || line.slice(at, at + 2) === "$(") unclear = true;
        text += line[at];
        at++;
      }
      if (at >= line.length) return { commands, operators, unclear: true };
      word = (word ?? "") + text;
      at++;
    } else if (char === "\\") {
      word = (word ?? "") + (line[at + 1] ?? "");
      at += 2;
    } else if (char === " " || char === "\t") {
      end();
      at++;
    } else if (two === "&&" || two === "||" || two === "|&") {
      separate(two);
      at += 2;
    } else if (char === "\n" || char === ";" || char === "|") {
      separate(char);
      at++;
    } else if (two === "&>") {
      end();
      at = target(at + (line[at + 2] === ">" ? 3 : 2));
    } else if (char === "&") {
      separate(char);
      at++;
    } else if (char === ">" || char === "<") {
      if (two === "<<") unclear = true;
      // A file descriptor written before the operator belongs to it, not to the command.
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      end();
      at++;
      if (line[at] === ">" || line[at] === "|" || line[at] === "&") at++;
      at = target(at);
    } else {
      if (
        char === "`" ||
        char === "(" ||
        char === ")" ||
        char === "{" ||
        char === "}" ||
        two === "$("
      ) {
        unclear = true;
      }
      word = (word ?? "") + char;
      at++;
    }
  }
  end();
  return { commands, operators, unclear };
}

/**
 * The simple commands of a shell line as the shell reads them, and whether the lexer followed all of it (`unclear` marks
 * substitutions, groups, here-documents and unterminated quotes).
 */
export function shellCommands(line: string): {
  readonly commands: readonly string[][];
  readonly unclear: boolean;
} {
  const { commands, unclear } = lex(line);
  return { commands, unclear };
}

/**
 * The simple commands of a shell line, as words, two ways: as the shell lexes them, and split roughly at every operator
 * even inside quotes, so a command hidden in a quoted script is found too.
 */
export function simpleCommands(line: string): string[][] {
  return [
    ...lex(line).commands,
    ...line.split(/&&|\|\||[;|\n]/).map((segment) =>
      segment
        .split(/\s+/)
        .filter((word) => word !== "")
        .map((word) => unquote(word).replace(/^[$({`]+|[)}`]+$/g, "")),
    ),
  ];
}

/**
 * Whether the command pushes with force or deletes a remote ref. Two checks must both find nothing: the rough split
 * of the line, and the lexed simple commands; a line the lexer does not follow is blocked when it names `git`, `push`
 * and a forcing word in the same simple command.
 */
function forcePush(command: string): boolean {
  if (roughForcePush(command)) return true;
  const { commands, unclear } = lex(command);
  if (commands.some(pushesWithForce)) return true;
  if (!unclear) return false;
  return commands.some((simple) => {
    const words = simple
      .flatMap((word) => word.split(/[\s;&|<>()`$"'{}\\]+/))
      .filter((word) => word !== "");
    return words.includes("git") && words.includes("push") && words.some(rewritesRemote);
  });
}

export type CommandCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Checks a command against the denylist. Pushes are judged per simple command; the other rules match anywhere in the
 * line, which is stricter, and is what a rule that spans a pipeline (`curl … | sh`) needs.
 */
export function checkCommand(command: string): CommandCheck {
  if (forcePush(command)) return { ok: false, reason: "force or delete push" };
  for (const [pattern, reason] of DENY) {
    if (pattern.test(command)) return { ok: false, reason };
  }
  return { ok: true };
}

/** A hook that blocks denied `bash` calls before they run; the model sees the reason as the call's result. */
export const guardHook = () =>
  hook(ToolTask, {
    beforeTool: async (call) => {
      if (call.name !== "bash") return undefined;
      const command = call.arguments.command;
      // A throw blocks too, so a malformed call never reaches the shell.
      if (typeof command !== "string") return { block: "superagent guard: no command" };
      const check = checkCommand(command);
      return check.ok ? undefined : { block: `superagent guard: ${check.reason}` };
    },
  });

/** The guard of subagents, which may never force-push. */
export const guardExtension = defineExtension({ name: "guard", hooks: [guardHook()] });
