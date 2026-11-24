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

/** Known internal superagent / session orchestration tools mapped to plain human phrases. */
const INTERNAL_TOOL_PHRASE: Readonly<
  Record<string, { readonly past: string; readonly active: string; readonly summary: string }>
> = {
  work_item_message: {
    past: "Messaged worker",
    active: "Messaging worker",
    summary: "messaged worker",
  },
  subagent_message: {
    past: "Messaged subagent",
    active: "Messaging subagent",
    summary: "messaged subagent",
  },
  work_item_start: { past: "Started work", active: "Starting work", summary: "started work" },
  work_item_fork: { past: "Forked work", active: "Forking work", summary: "forked work" },
  conversation_fork: { past: "Forked chat", active: "Forking chat", summary: "forked chat" },
  conversation_entries: {
    past: "Read chat",
    active: "Reading chat",
    summary: "read a conversation",
  },
  work_items: {
    past: "Checked work",
    active: "Checking work",
    summary: "checked work items",
  },
  work_item_result: {
    past: "Read result",
    active: "Reading result",
    summary: "checked work items",
  },
  work_item_changes: {
    past: "Inspected diff",
    active: "Inspecting diff",
    summary: "inspected changes",
  },
  work_item_eval: {
    past: "Evaluated work",
    active: "Evaluating work",
    summary: "evaluated work",
  },
  work_item_eval_read: {
    past: "Read evaluation",
    active: "Reading evaluation",
    summary: "evaluated work",
  },
  work_item_eval_decide: {
    past: "Decided evaluation",
    active: "Deciding evaluation",
    summary: "evaluated work",
  },
  work_item_ignore: { past: "Ignored item", active: "Ignoring item", summary: "updated work" },
  work_item_unsubscribe: {
    past: "Unsubscribed",
    active: "Unsubscribing",
    summary: "updated work",
  },
  work_item_drop: { past: "Dropped item", active: "Dropping item", summary: "updated work" },
  subagent_spawn: {
    past: "Started subagent",
    active: "Starting subagent",
    summary: "started subagent",
  },
  subagent_list: {
    past: "Listed subagents",
    active: "Listing subagents",
    summary: "checked subagents",
  },
  subagent_status: {
    past: "Checked subagent",
    active: "Checking subagent",
    summary: "checked subagents",
  },
  subagent_result: {
    past: "Read subagent",
    active: "Reading subagent",
    summary: "checked subagents",
  },
  subagent_stop: {
    past: "Stopped subagent",
    active: "Stopping subagent",
    summary: "stopped subagent",
  },
  reply: { past: "Replied", active: "Replying", summary: "replied" },
  nothing_to_report: {
    past: "Quiet check",
    active: "Completing check",
    summary: "completed quiet check",
  },
  schedule: { past: "Scheduled", active: "Scheduling", summary: "updated schedule" },
  deployed_version: {
    past: "Checked version",
    active: "Checking version",
    summary: "checked version",
  },
  gh: { past: "Ran gh", active: "Running gh", summary: "ran gh" },
  ci_runs: { past: "Checked CI", active: "Checking CI", summary: "checked CI runs" },
  deploy_state: {
    past: "Checked deploy",
    active: "Checking deploy",
    summary: "checked the deploy",
  },
  base_checks: {
    past: "Checked main's checks",
    active: "Checking main's checks",
    summary: "checked main's checks",
  },
  fetch_url: { past: "Fetched URL", active: "Fetching URL", summary: "fetched URL" },
};

const humanizeIdentifier = (name: string): string => name.replace(/_/g, " ").trim();

type Category = "read" | "edit" | "test" | "check" | "command" | "search" | "internal" | "other";

/** A laptop tool is the cloud computer's tool of the same name run on the person's own machine (src/laptop/tools.ts). */
const LAPTOP_PREFIX = "laptop_";
const CLOUD_TOOLS = new Set(["bash", "read", "write", "edit"]);
const laptopOf = (tool: { readonly name: string; readonly args: Record<string, unknown> }) =>
  tool.name.startsWith(LAPTOP_PREFIX) && CLOUD_TOOLS.has(tool.name.slice(LAPTOP_PREFIX.length))
    ? typeof tool.args.machine === "string" && tool.args.machine !== ""
      ? tool.args.machine
      : "a laptop"
    : undefined;
/** The cloud computer's tool a laptop tool runs, or the name itself. */
const computerTool = (name: string): string =>
  name.startsWith(LAPTOP_PREFIX) && CLOUD_TOOLS.has(name.slice(LAPTOP_PREFIX.length))
    ? name.slice(LAPTOP_PREFIX.length)
    : name;

/**
 * Where one step ran, as its row says it: `on ada-mbp` for a laptop's, and `on the cloud computer` for the cloud
 * computer's when the same work also ran on a laptop. Work that ran only on the cloud computer says nothing: that is
 * where everything runs unless a laptop is named.
 */
export function stepPlace(
  tool: { readonly name: string; readonly args: Record<string, unknown> },
  tools: readonly { readonly name: string; readonly args: Record<string, unknown> }[],
): string {
  const machine = laptopOf(tool);
  if (machine !== undefined) return `on ${machine}`;
  return CLOUD_TOOLS.has(tool.name) && tools.some((each) => laptopOf(each) !== undefined)
    ? "on the cloud computer"
    : "";
}

/** Where a capsule's work ran, when any of it ran on a laptop: `on ada-mbp and the cloud computer`. */
const placesOf = (tools: readonly CapsuleToolInput[]): string => {
  const machines = [...new Set(tools.flatMap((tool) => laptopOf(tool) ?? []))];
  if (machines.length === 0) return "";
  const places = tools.some((tool) => CLOUD_TOOLS.has(tool.name))
    ? [...machines, "the cloud computer"]
    : machines;
  return `on ${places.length === 1 ? places[0] : `${places.slice(0, -1).join(", ")} and ${places.at(-1)}`}`;
};

const classify = (name: string, target: string): Category => {
  name = computerTool(name);
  if (name === "read" || name === "repository_file") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "search_conversations" || name === "search_history") return "search";
  if (name === "lint") return "check";
  if (name === "bash") {
    if (TEST_CMD.test(target)) return "test";
    if (CHECK_CMD.test(target)) return "check";
    return "command";
  }
  if (name in INTERNAL_TOOL_PHRASE) return "internal";
  return "other";
};

/** Human-readable verb for one step in an expanded Work Capsule timeline. */
export function stepVerb(name: string, status: ToolDisplayStatus, target = ""): string {
  if (status === "denied") return deniedVerb(name, target);
  const active = status === "running" || status === "waiting";
  const internal = INTERNAL_TOOL_PHRASE[name];
  if (internal !== undefined) return active ? internal.active : internal.past;
  switch (classify(name, target)) {
    case "read":
      return active ? "Reading" : "Read";
    case "edit":
      return computerTool(name) === "write"
        ? active
          ? "Writing"
          : "Wrote"
        : active
          ? "Editing"
          : "Edited";
    case "test":
      return active ? "Running tests" : "Ran tests";
    case "check":
      return active ? "Checking" : "Checked";
    case "command":
      return active ? "Running" : "Ran";
    case "search":
      return active ? "Searching" : "Searched";
    case "internal":
    case "other":
      return name.includes("_") ? capitalize(humanizeIdentifier(name)) : name;
  }
}

/** A denied step did not run: its verb names what it would have done ("Run", "Edit"), and its status says Denied. */
function deniedVerb(name: string, target: string): string {
  switch (classify(name, target)) {
    case "read":
      return "Read";
    case "edit":
      return computerTool(name) === "write" ? "Write" : "Edit";
    case "test":
      return "Run tests";
    case "check":
      return "Check";
    case "command":
      return "Run";
    case "search":
      return "Search";
    case "internal":
    case "other":
      return stepVerb(name, "completed", target);
  }
}

const capitalize = (text: string): string =>
  text.length === 0 ? text : `${text[0]!.toUpperCase()}${text.slice(1)}`;

const activePhrase = (tool: CapsuleToolInput, target: string): string => {
  const internal = INTERNAL_TOOL_PHRASE[tool.name];
  if (internal !== undefined) {
    return target === "" ? `${internal.active}…` : `${internal.active} ${firstLine(target, 32)}…`;
  }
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
    case "internal":
    case "other": {
      const cleanName = humanizeIdentifier(tool.name);
      return target === ""
        ? `Running ${cleanName}…`
        : `Running ${cleanName} ${firstLine(target, 32)}…`;
    }
  }
};

/**
 * Synthesizes the single-line label of an inline Work Capsule:
 * - While running/waiting: a live morphing heartbeat ("Running tests… (step 2 of 4)").
 * - When settled: a human-phrased summary ("Read 3 files, edited 2, ran tests").
 */
/**
 * The phrase for the step a capsule is on now — "Running shell make test…" — and "" when nothing is running or
 * waiting. A running turn names its work with it, so its live line and its capsule say the same words.
 */
export function activePhraseOf(tools: readonly CapsuleToolInput[]): string {
  const current =
    tools.find((tool) => tool.status === "running") ??
    tools.find((tool) => tool.status === "waiting");
  if (current === undefined) return "";
  const phrase = activePhrase(current, toolTarget(current.args));
  const machine = laptopOf(current);
  return machine === undefined ? phrase : `${phrase.replace(/…$/u, "")} on ${machine}…`;
}

export function summarizeWorkCapsule(all: readonly CapsuleToolInput[]): string {
  if (all.length === 0) return "";
  // A call the person denied did not run: it is told apart, not counted as work done or as a failure.
  const denied = all.filter((tool) => tool.status === "denied").length;
  const tools = all.filter((tool) => tool.status !== "denied");
  if (tools.length === 0) return `${denied} ${denied === 1 ? "call" : "calls"} denied`;
  const activeIndex = tools.findIndex((tool) => tool.status === "running");
  const waitingIndex =
    activeIndex === -1 ? tools.findIndex((tool) => tool.status === "waiting") : activeIndex;
  if (waitingIndex !== -1) {
    const phrase = activePhraseOf(tools);
    return tools.length === 1 ? phrase : `${phrase} (step ${waitingIndex + 1} of ${tools.length})`;
  }

  let reads = 0;
  let edits = 0;
  let tests = 0;
  let checks = 0;
  let commands = 0;
  let searches = 0;
  const internals: string[] = [];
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
      case "internal":
        internals.push(INTERNAL_TOOL_PHRASE[tool.name]!.summary);
        break;
      case "other":
        others.push(humanizeIdentifier(tool.name));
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
  for (const phrase of new Set(internals)) {
    parts.push(phrase);
  }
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
      ? `Completed ${tools.length} ${tools.length === 1 ? "step" : "steps"}`
      : capitalize(parts.slice(0, 3).join(", ")) +
        (parts.length > 3 ? ` +${parts.length - 3}` : "");

  const places = placesOf(tools);
  const placed = places === "" ? summary : `${summary} ${places}`;
  const failed = tools.filter((tool) => tool.status === "failed").length;
  const notes = [
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(denied > 0 ? [`${denied} denied`] : []),
  ];
  return notes.length > 0 ? `${placed} (${notes.join(", ")})` : placed;
}
