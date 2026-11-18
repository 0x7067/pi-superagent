import type { ToolDisplayStatus } from "./transcript-rows.ts";

export interface CapsuleToolInput {
  readonly name: string;
  readonly status: ToolDisplayStatus;
  readonly args: Record<string, unknown>;
}

const firstLine = (text: string, limit = 84): string => {
  const line = (text.split("\n")[0] ?? "").trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
};

/** Extracts the primary target (command, path, query, or first string argument) of a tool call. */
export function toolTarget(args: Record<string, unknown>): string {
  for (const key of [
    "command",
    "cmd",
    "path",
    "file",
    "url",
    "query",
    "term",
    "question",
    "title",
    "label",
    "id",
  ]) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return firstLine(value);
    if (typeof value === "number") return String(value);
  }
  const first = Object.values(args).find(
    (value) => typeof value === "string" && value.trim() !== "",
  );
  return typeof first === "string" ? firstLine(first) : "";
}

const TEST_CMD =
  /\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|pnpm\s+(?:app:)?test|npm\s+test|bun\s+test)\b/i;
const CHECK_CMD =
  /\b(?:oxlint|eslint|tsc|oxfmt|prettier|pnpm\s+(?:lint|check|format|build)|cargo\s+check)\b/i;

type Category = "read" | "edit" | "test" | "check" | "command" | "search" | "other";

const classify = (name: string, target: string): Category => {
  if (name === "read" || name === "repository_file") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "search_conversations" || name === "search_history") return "search";
  if (name === "lint") return "check";
  if (name === "bash") {
    if (TEST_CMD.test(target)) return "test";
    if (CHECK_CMD.test(target)) return "check";
    return "command";
  }
  return "other";
};

/** Human-readable verb for one step in an expanded Work Capsule timeline. */
export function stepVerb(name: string, status: ToolDisplayStatus, target = ""): string {
  const active = status === "running" || status === "waiting";
  switch (classify(name, target)) {
    case "read":
      return active ? "Reading" : "Read";
    case "edit":
      return name === "write" ? (active ? "Writing" : "Wrote") : active ? "Editing" : "Edited";
    case "test":
      return active ? "Running tests" : "Ran tests";
    case "check":
      return active ? "Checking" : "Checked";
    case "command":
      return active ? "Running" : "Ran";
    case "search":
      return active ? "Searching" : "Searched";
    case "other":
      return name;
  }
}

const capitalize = (text: string): string =>
  text.length === 0 ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;

const activePhrase = (tool: CapsuleToolInput, target: string): string => {
  const category = classify(tool.name, target);
  switch (category) {
    case "read":
      return target === "" ? "Reading file…" : `Reading ${firstLine(target, 42)}…`;
    case "edit":
      return target === "" ? "Editing file…" : `Editing ${firstLine(target, 42)}…`;
    case "test":
      return "Running tests…";
    case "check":
      return target === "" ? "Running checks…" : `Checking ${firstLine(target, 38)}…`;
    case "command":
      return target === "" ? "Running command…" : `Running ${firstLine(target, 42)}…`;
    case "search":
      return target === "" ? "Searching history…" : `Searching "${firstLine(target, 32)}"…`;
    case "other":
      return target === ""
        ? `Running ${tool.name}…`
        : `Running ${tool.name} ${firstLine(target, 32)}…`;
  }
};

/**
 * Synthesizes the single-line label of an inline Work Capsule:
 * - While running/waiting: a live morphing heartbeat ("Running tests… · step 2 of 4").
 * - When settled: a human-phrased summary ("Read 3 files, edited 2, ran tests").
 */
export function summarizeWorkCapsule(tools: readonly CapsuleToolInput[]): string {
  if (tools.length === 0) return "";
  const activeIndex = tools.findIndex((tool) => tool.status === "running");
  const waitingIndex =
    activeIndex === -1 ? tools.findIndex((tool) => tool.status === "waiting") : activeIndex;
  if (waitingIndex !== -1) {
    const current = tools[waitingIndex]!;
    const phrase = activePhrase(current, toolTarget(current.args));
    return tools.length === 1 ? phrase : `${phrase} · step ${waitingIndex + 1} of ${tools.length}`;
  }

  let reads = 0;
  let edits = 0;
  let tests = 0;
  let checks = 0;
  let commands = 0;
  let searches = 0;
  const others: string[] = [];

  for (const tool of tools) {
    const target = toolTarget(tool.args);
    switch (classify(tool.name, target)) {
      case "read":
        reads += 1;
        break;
      case "edit":
        edits += 1;
        break;
      case "test":
        tests += 1;
        break;
      case "check":
        checks += 1;
        break;
      case "command":
        commands += 1;
        break;
      case "search":
        searches += 1;
        break;
      case "other":
        others.push(tool.name);
        break;
    }
  }

  const parts: string[] = [];
  if (reads > 0) parts.push(`read ${reads} ${reads === 1 ? "file" : "files"}`);
  if (edits > 0)
    parts.push(`edited ${edits} ${reads > 0 ? "" : edits === 1 ? "file" : "files"}`.trim());
  if (tests > 0) parts.push("ran tests");
  if (checks > 0) parts.push("ran checks");
  if (commands > 0) parts.push(`ran ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (searches > 0) parts.push("searched history");
  if (others.length > 0) {
    const unique = [...new Set(others)];
    if (unique.length === 1 && parts.length < 3) {
      parts.push(`ran ${unique[0]}`);
    } else {
      parts.push(`${others.length} ${others.length === 1 ? "step" : "steps"}`);
    }
  }

  const summary =
    parts.length === 0
      ? `Used ${tools.length} ${tools.length === 1 ? "tool" : "tools"}`
      : capitalize(parts.slice(0, 3).join(", ")) +
        (parts.length > 3 ? ` +${parts.length - 3}` : "");

  const failed = tools.filter((tool) => tool.status === "failed").length;
  return failed > 0 ? `${summary} · ${failed} failed` : summary;
}
