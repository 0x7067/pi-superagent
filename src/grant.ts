/** Why a request was accepted. Written once when its Job is created and never changed. */
export type Grant = {
  /** Where the request arrived. */
  readonly source: "github" | "slack" | "chat";
  /** Who asked: a GitHub login for github, a verified identity for chat. */
  readonly by: string;
  /** explicit: a person addressed the agent. inferred: triage proposed it, and a person or the team's rule approved. */
  readonly strength: "explicit" | "inferred";
  /**
   * What let this request in: the allow list, repository write access, being a bot whose review is admitted, web-chat
   * access, or a rule the team wrote that starts work nobody asked for (`triage: start`, a failed run of a merge).
   */
  readonly allowedBy: "allow" | "writer" | "bot" | "access" | "rule";
  /** The label of the work rule that started this without a mention, when one did. */
  readonly label?: string;
  /**
   * A fork of another work item's conversation: the item it came from, that item's conversation, and the message it
   * was taken from. Written once, when the fork's item opens.
   */
  readonly fork?: {
    readonly item: string;
    readonly conversationId: number;
    readonly entry: number;
    /** The tool call that made the fork, so a rerun of it finds the item instead of making another. */
    readonly byTask?: string;
  };
};

/** The grant of a GitHub request admitted by `allowedBy`, for the work rule's `label` when one started it. */
export function githubGrant(by: string, allowedBy: Grant["allowedBy"], label?: string): Grant {
  return {
    source: "github",
    by,
    strength: "explicit",
    allowedBy,
    ...(label === undefined ? {} : { label }),
  };
}

const SOURCES = ["github", "slack", "chat"] as const;
const STRENGTHS = ["explicit", "inferred"] as const;
const ALLOWED_BY = ["allow", "writer", "bot", "access", "rule"] as const;

const isOneOf = <T extends string>(options: readonly T[], value: unknown): value is T =>
  options.some((option) => option === value);

/** A grant read back from a message, or undefined when the value is not one. */
export function parseGrant(value: unknown): Grant | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const source: unknown = Reflect.get(value, "source");
  const by: unknown = Reflect.get(value, "by");
  const strength: unknown = Reflect.get(value, "strength");
  const allowedBy: unknown = Reflect.get(value, "allowedBy");
  const label: unknown = Reflect.get(value, "label");
  const fork: unknown = Reflect.get(value, "fork");
  if (
    !isOneOf(SOURCES, source) ||
    typeof by !== "string" ||
    !isOneOf(STRENGTHS, strength) ||
    !isOneOf(ALLOWED_BY, allowedBy) ||
    (label !== undefined && typeof label !== "string") ||
    (fork !== undefined && parseFork(fork) === undefined)
  ) {
    return undefined;
  }
  return {
    source,
    by,
    strength,
    allowedBy,
    ...(label === undefined ? {} : { label }),
    ...(fork === undefined ? {} : { fork: parseFork(fork)! }),
  };
}

/** A fork's origin read back from a grant, or undefined when the value is not one. */
function parseFork(value: unknown): Grant["fork"] {
  if (typeof value !== "object" || value === null) return undefined;
  const item: unknown = Reflect.get(value, "item");
  const conversationId: unknown = Reflect.get(value, "conversationId");
  const entry: unknown = Reflect.get(value, "entry");
  const byTask: unknown = Reflect.get(value, "byTask");
  if (
    typeof item !== "string" ||
    typeof conversationId !== "number" ||
    !Number.isSafeInteger(conversationId) ||
    typeof entry !== "number" ||
    !Number.isSafeInteger(entry) ||
    (byTask !== undefined && typeof byTask !== "string")
  ) {
    return undefined;
  }
  return { item, conversationId, entry, ...(byTask === undefined ? {} : { byTask }) };
}

const place = (source: Grant["source"]): string => {
  switch (source) {
    case "github":
      return "GitHub";
    case "slack":
      return "Slack";
    case "chat":
      return "the chat";
  }
};

const admission = (allowedBy: Grant["allowedBy"]): string => {
  switch (allowedBy) {
    case "allow":
      return "the allow list";
    case "writer":
      return "write access";
    case "bot":
      return "bot review";
    case "access":
      return "chat access";
    case "rule":
      return "the team's rule";
  }
};

/** The one line the item detail shows: who asked, where, and what let them in. */
export function grantSentence(grant: Grant): string {
  switch (grant.strength) {
    case "inferred":
      return grant.allowedBy === "rule"
        ? `Opened by ${grant.by} on ${place(grant.source)}, started by triage under the team's rule`
        : `Proposed by triage, approved by ${grant.by} on ${place(grant.source)}`;
    case "explicit":
      return grant.fork === undefined
        ? `Asked by ${grant.by} on ${place(grant.source)}, allowed by ${admission(grant.allowedBy)}` +
            (grant.label === undefined ? "" : ` (label ${grant.label})`)
        : `Forked by ${grant.by} on ${place(grant.source)} from ${grant.fork.item} at message ${grant.fork.entry}`;
  }
}
