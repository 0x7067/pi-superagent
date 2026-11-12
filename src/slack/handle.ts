import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { GitHubPort } from "../github/client.ts";
import { decide } from "../github/decide.ts";
import { slackLogin, type SuperagentConfig } from "../github/config.ts";
import {
  dispatchSlack,
  explainSlack,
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
    if (!config.triage) return "ignored: thread has no work item";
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
  if (login === undefined) {
    if (!mention) return "ignored: author not allowed";
    await explain("unmapped");
    return "refused: user not mapped";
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
  const first = judge();
  if (!first.act) {
    if (first.reason === `author ${login} not in allow list`) {
      if (!mention) return "ignored: author not allowed";
      await explain("not-allowed");
      return "refused: user not allowed";
    }
    return `skipped: ${first.reason}`;
  }
  if (unowned) {
    const note = { channel: event.channel, ts: event.ts, text: event.text.trim() };
    if (note.text === "") return "ignored: no request";
    return `triage: ${await proposeSlackMessage(harness, workItems, note, context)}`;
  }
  const text = withoutMentions(event.text);
  if (text === "") return "ignored: no request";
  // A thread an item owns takes the message as a follow-up, whatever issue it names.
  const number = mention && !threadOwned ? namedIssue(text) : undefined;
  let issue: { number: number; title: string } | undefined;
  let allowedBy = first.allowedBy;
  if (number !== undefined) {
    const found = await github.issue(number);
    if (found === null || found.pullRequest) {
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
    const decision = judge({ number, title: found.title, labels: found.labels });
    if (!decision.act) return `skipped: ${decision.reason}`;
    allowedBy = decision.allowedBy;
    issue = { number, title: found.title };
  }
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
