import { decideRequest } from "../request-policy.ts";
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

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function mentions(body: string, mention: string): boolean {
  return new RegExp(`(^|[^\\w@])${escape(mention)}(?![\\w-])`, "i").test(body);
}

export function stripMention(body: string, mention: string): string {
  return body.replace(new RegExp(escape(mention), "gi"), "").trim();
}

export function decide(
  trigger: Trigger,
  config: SuperagentConfig,
  botLogin = config.mention.slice(1),
) {
  return decideRequest(
    {
      ...trigger,
      botLogin,
      addressed: mentions(trigger.body, config.mention),
    },
    config,
  );
}
