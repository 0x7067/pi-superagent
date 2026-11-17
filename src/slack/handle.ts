import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { GitHubPort } from "../github/client.ts";
import { decide } from "../github/decide.ts";
import { slackLogin, type SuperagentConfig } from "../github/config.ts";
import {
  dispatchSlack,
  explainSlack,
  noteContext,
  ownsSlackThread,
  proposeSlackMessage,
  type WorkItemDeps,
  type WorkItemExtension,
} from "../workitems.ts";
import { postOnce, type SlackPort } from "./client.ts";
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
  const threadOwned = await ownsSlackThread(harness, event.channel, event.threadTs, context);
  const owned = mention || threadOwned;
  // What nobody addressed to the agent and no item owns is offered to triage, when the team turned it on.
  const unowned = !owned;
  if (unowned) {
    if (config.triage === "off") return "ignored: thread has no work item";
    if (event.threadTs !== event.ts) return "ignored: reply in a thread without a work item";
    // A message that names someone is addressed, perhaps to the bot: its mention event decides.
    if (/<@[A-Z0-9]+/.test(event.text)) return "ignored: addressed message";
  }
  const login = slackLogin(config, event.user);
  // An explanation is a courtesy: a failure never changes what the delivery answers.
  const explain = async (reason: "unmapped" | "not-allowed"): Promise<void> => {
    try {
      await explainSlack(
        harness,
        slack,
        { channel: event.channel, threadTs: event.threadTs, user: event.user, reason },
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
  };
  /**
   * A message from someone who may not ask reaches the open work items of its thread as context; `otherwise` is the
   * answer when none takes it.
   */
  const asContext = async (author: string, otherwise: string): Promise<string> => {
    const words = withoutMentions(event.text);
    if (!threadOwned || words === "") return otherwise;
    const taken = await noteContext(
      harness,
      { kind: "slack", channel: event.channel, threadTs: event.threadTs },
      { key: `slack-${event.channel}-${event.ts}`, author, where: "on Slack", text: words },
      context,
    );
    return taken === "no work item" ? otherwise : taken;
  };
  if (login === undefined) {
    const author = `Slack user ${event.user}`;
    if (!mention) return asContext(author, "ignored: author not allowed");
    await explain("unmapped");
    return asContext(author, "refused: user not mapped");
  }
  // The decision a GitHub comment gets: the mapped login as author, the agent's mention as the body.
  const writer =
    config.allowWriters && !config.allow.includes(login.toLowerCase())
      ? await github.canWrite(login)
      : false;
  const judge = (issue?: { number: number; title: string; labels: readonly string[] }) =>
    decide(
      {
        issue: issue?.number ?? 0,
        commentId: 0,
        author: login,
        body: config.mention,
        title: issue?.title ?? "",
        labels: issue?.labels ?? [],
        writer,
      },
      config,
    );
  const text = unowned ? event.text.trim() : withoutMentions(event.text);
  if (text === "") return "ignored: no request";
  // A thread an item owns takes the message as a follow-up, whatever issue it names.
  const number = mention && !threadOwned ? namedIssue(text) : undefined;
  // Read before the decision, which needs the issue's labels; this read answers nobody.
  const found = number === undefined ? undefined : await github.issue(number);
  const existing = found ?? undefined;
  // The one decision of this message, as a GitHub comment on the issue gets it.
  const decision = judge(
    number === undefined || existing === undefined
      ? undefined
      : { number, title: existing.title, labels: existing.labels },
  );
  if (!decision.act) {
    if (decision.why === "not allowed") {
      if (!mention) return asContext(login, "ignored: author not allowed");
      await explain("not-allowed");
      return asContext(login, "refused: user not allowed");
    }
    return `skipped: ${decision.reason}`;
  }
  if (unowned) {
    return `triage: ${await proposeSlackMessage(harness, workItems, { channel: event.channel, ts: event.ts, text }, context)}`;
  }
  let issue: { number: number; title: string } | undefined;
  if (number !== undefined) {
    // Only a person the decision accepted is answered.
    if (found === null || found?.pullRequest === true) {
      const refusal =
        found === null
          ? { key: "issue-not-found", text: `Issue #${number} was not found in ${config.repo}.` }
          : {
              key: "not-an-issue",
              text: `#${number} is a pull request. Name an issue, or describe the work.`,
            };
      await postOnce(slack, {
        channel: event.channel,
        threadTs: event.threadTs,
        text: refusal.text,
        key: `${refusal.key}:${event.channel}:${event.ts}`,
      });
      return `refused: ${refusal.key}`;
    }
    if (existing !== undefined) issue = { number, title: existing.title };
  }
  const allowedBy = decision.allowedBy;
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
