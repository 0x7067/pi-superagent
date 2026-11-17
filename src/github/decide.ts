import type { SuperagentConfig } from "./config.ts";

/** A comment that may ask the agent to work. */
export type Trigger = {
  readonly issue: number;
  readonly commentId: number;
  readonly author: string;
  readonly body: string;
  readonly title: string;
  readonly labels: readonly string[];
  /** Written by a GitHub App or another automated account. */
  readonly bot?: boolean;
  /** The comment is on a pull request, not an issue. */
  readonly pullRequest?: boolean;
  /** The author has write access to the repository. */
  readonly writer?: boolean;
};

/** An accepted request says what let its author in, and the work rule that started it when no mention did. */
export type Decision =
  | {
      readonly act: true;
      readonly reason: string;
      readonly allowedBy: "allow" | "writer";
      readonly label?: string;
    }
  | { readonly act: false; readonly why: Refusal; readonly reason: string };

/** Why a request was not acted on; `reason` says the same in words. */
export type Refusal = "own comment" | "ignored by rule" | "not allowed" | "no mention";

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function mentions(body: string, mention: string): boolean {
  return new RegExp(`(^|[^\\w@])${escape(mention)}(?![\\w-])`, "i").test(body);
}

export function stripMention(body: string, mention: string): string {
  return body.replace(new RegExp(escape(mention), "gi"), "").trim();
}

/** Act only when an allowed person asks, or when a team-written rule allows it. */
export function decide(trigger: Trigger, config: SuperagentConfig): Decision {
  const author = trigger.author.toLowerCase();
  if (author === config.mention.slice(1).toLowerCase()) {
    return { act: false, why: "own comment", reason: "own comment" };
  }
  const has = (action: "work" | "ignore") =>
    config.rules.find(
      (rule) =>
        rule.enabled !== false &&
        rule.action === action &&
        rule.label !== undefined &&
        trigger.labels.includes(rule.label),
    );
  if (has("ignore") !== undefined) {
    return { act: false, why: "ignored by rule", reason: "ignored by rule" };
  }
  const allowedBy = config.allow.includes(author)
    ? "allow"
    : config.allowWriters && trigger.writer === true
      ? "writer"
      : undefined;
  if (allowedBy === undefined) {
    return { act: false, why: "not allowed", reason: `author ${trigger.author} not in allow list` };
  }
  if (mentions(trigger.body, config.mention)) {
    return { act: true, reason: "mentioned by allowed user", allowedBy };
  }
  const work = has("work");
  if (work !== undefined) {
    return { act: true, reason: `rule: label ${work.label}`, allowedBy, label: work.label };
  }
  return { act: false, why: "no mention", reason: "no mention" };
}
