import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { GitHubPort } from "../github/client.ts";
import { slackLogin, type SuperagentConfig } from "../github/config.ts";
import type { Grant } from "../grant.ts";
import {
  dispatchSlack,
  explainSlack,
  ownsSlackThread,
  type WorkItemDeps,
  type WorkItemExtension,
} from "../workitems.ts";
import type { SlackPort } from "./client.ts";
import type { SlackEvent } from "./events.ts";

type Handled = Extract<SlackEvent, { kind: "mention" | "message" }>;

/** The text of a message without the `<@U…>` mentions, which name the bot and carry no request. */
const withoutMentions = (text: string): string =>
  text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "").trim();

/** The first issue number a message names, as `#12`; Slack's own `<#C…>` channel links never match. */
const namedIssue = (text: string): number | undefined => {
  const found = /(?:^|[^\w&])#(\d+)\b/.exec(text)?.[1];
  return found === undefined ? undefined : Number(found);
};

/**
 * One verified Slack message for the served repository. A mention starts or continues work; a plain message counts
 * only inside a thread a work item owns. The allow list is the one a GitHub comment is judged by.
 */
export async function handleSlack(
  input: {
    readonly harness: Harness;
    readonly workItems: WorkItemExtension;
    readonly deps: WorkItemDeps;
    readonly config: SuperagentConfig;
    readonly github: GitHubPort;
    readonly slack: SlackPort;
    readonly event: Handled;
  },
  context: Context,
): Promise<string> {
  const { harness, workItems, deps, config, github, slack, event } = input;
  const mention = event.kind === "mention";
  if (!mention && !(await ownsSlackThread(harness, event.channel, event.threadTs, context))) {
    return "ignored: thread has no work item";
  }
  const login = slackLogin(config, event.user);
  let allowedBy: Grant["allowedBy"] | undefined;
  if (login !== undefined) {
    if (config.allow.includes(login.toLowerCase())) allowedBy = "allow";
    else if (config.allowWriters && (await github.canWrite(login))) allowedBy = "writer";
  }
  if (login === undefined || allowedBy === undefined) {
    if (!mention) return "ignored: author not allowed";
    // An explanation is a courtesy: a failure never changes what the delivery answers.
    try {
      await explainSlack(
        harness,
        slack,
        {
          channel: event.channel,
          threadTs: event.threadTs,
          user: event.user,
          reason: login === undefined ? "unmapped" : "not-allowed",
        },
        context,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Slack explanation failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return login === undefined ? "refused: user not mapped" : "refused: user not allowed";
  }
  const text = withoutMentions(event.text);
  if (text === "") return "ignored: no request";
  const number = mention ? namedIssue(text) : undefined;
  const issue =
    number === undefined
      ? undefined
      : { number, title: (await github.issueTitle(number)) ?? `Issue #${number}` };
  return dispatchSlack(
    harness,
    workItems,
    deps,
    config,
    {
      keys: [event.eventId, `${event.channel}:${event.ts}`],
      channel: event.channel,
      threadTs: event.threadTs,
      ts: event.ts,
      text,
      author: login,
      grant: { source: "slack", by: login, strength: "explicit", allowedBy },
      mayStart: mention,
      ...(issue === undefined ? {} : { issue }),
    },
    context,
  );
}
