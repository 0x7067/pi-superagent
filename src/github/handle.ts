import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { githubGrant } from "../grant.ts";
import {
  dispatchFeedback,
  dispatchRunFailure,
  dispatchWorkItem,
  explainEnded,
  explainNotAllowed,
  type Feedback,
  noteContext,
  noteReviewer,
  placementOf,
  proposeWorkItem,
  type WorkItemDeps,
  type WorkItemExtension,
} from "../workitems.ts";
import type { GitHubPort } from "./client.ts";
import type { SuperagentConfig } from "./config.ts";
import { decide, mentions } from "./decide.ts";
import type { GitHubEvent } from "./webhook.ts";

/** The GitHub deliveries that the repository's `.pi/superagent.yml` decides on. */
type Handled = Extract<GitHubEvent, { kind: "comment" | "opened" | "feedback" | "run-failed" }>;

/**
 * One verified GitHub delivery for the served repository, judged by its `.pi/superagent.yml`: the allow list and the
 * label rules are read on every delivery.
 */
export async function handleGitHub(
  input: {
    readonly harness: Harness;
    readonly workItems: WorkItemExtension;
    readonly deps: Pick<WorkItemDeps, "workerModel" | "sessionKey" | "git">;
    readonly config: SuperagentConfig;
    readonly github: GitHubPort;
    readonly event: Handled;
  },
  context: Context,
): Promise<string> {
  const { harness, workItems, deps, config, github, event } = input;
  // A delivery concerns one author, so GitHub is asked for that author's write access at most once.
  let writeAccess: Promise<boolean> | undefined;
  const hasWriteAccess = (author: string): Promise<boolean> =>
    (writeAccess ??= github.canWrite(author));
  const admittedBy = async (author: string): Promise<"allow" | "writer" | undefined> => {
    if (config.allow.includes(author.toLowerCase())) return "allow";
    return config.allowWriters && (await hasWriteAccess(author)) ? "writer" : undefined;
  };
  // An explanation is a courtesy: a failure is logged and never changes what the delivery answers.
  const explain = async (send: () => Promise<void>): Promise<void> => {
    try {
      await send();
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "GitHub explanation failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  };
  const botLogin = deps.git.username || config.mention.slice(1);
  const own = (author: string): boolean => author.toLowerCase() === botLogin.toLowerCase();
  /**
   * A message that asked nothing of the agent reaches the open work items subscribed to its thread as context;
   * `otherwise` is the answer when none is.
   */
  const asContext = async (
    thread: number,
    note: { key: string; author: string; where: string; text: string },
    otherwise: string,
  ): Promise<string> => {
    const taken = await noteContext(harness, { kind: "github", number: thread }, note, context);
    return taken === "no work item" ? otherwise : taken;
  };
  if (event.kind === "opened") {
    // Work nobody asked for needs a rule the team wrote, and here it only records what the agent would do.
    if (config.triage === "off") return "ignored: triage is off";
    // Under `triage: start` the team lets the agent begin what it could take, for an author who may ask for work
    // and for issues the agent filed itself. Anyone else's issue is only proposed.
    const starts =
      config.triage === "start" &&
      !config.record &&
      (own(event.issue.author) || (await admittedBy(event.issue.author)) !== undefined);
    if (own(event.issue.author) && !starts) return "ignored: own issue";
    return proposeWorkItem(
      harness,
      workItems,
      event.issue,
      context,
      starts ? placementOf(config) : undefined,
      config,
    );
  }
  if (event.kind === "run-failed") {
    if (event.run.branch !== config.baseBranch) return `ignored: run on ${event.run.branch}`;
    return dispatchRunFailure(harness, workItems, deps, config, event.run, context);
  }
  // What an allowed person or an automated reviewer writes on a work item's pull request goes to its worker,
  // mention or not: the thread is the work item's own.
  const feedback: Feedback | undefined =
    event.kind === "feedback"
      ? event.feedback
      : event.trigger.pullRequest === true
        ? {
            pull: event.trigger.issue,
            id: `comment-${event.trigger.commentId}`,
            commentId: event.trigger.commentId,
            author: event.trigger.author,
            body: event.trigger.body,
            bot: event.trigger.bot === true,
          }
        : undefined;
  if (feedback !== undefined) {
    if (own(feedback.author)) return "ignored: own comment";
    // A person's review of a work item's pull request earns them credit on its commits, whether it asks for work or not.
    if (event.kind === "feedback") await noteReviewer(harness, feedback, context);
    const note = {
      key: feedback.id,
      author: feedback.author,
      where:
        feedback.reviewCommentId === undefined
          ? `on #${feedback.pull}`
          : `in a review thread of #${feedback.pull}`,
      text: feedback.body,
    };
    const admitted = feedback.bot ? "bot" : await admittedBy(feedback.author);
    if (admitted !== undefined) {
      const result = await dispatchFeedback(
        harness,
        workItems,
        config,
        { ...feedback, grant: githubGrant(feedback.author, admitted) },
        context,
      );
      if (
        result === "no work item" &&
        !feedback.bot &&
        (event.kind === "feedback" || !mentions(feedback.body, config.mention))
      ) {
        await explain(() => explainEnded(harness, github, feedback, context));
      }
      // An automated reviewer wakes no ended item: its review reaches it as context, for when it resumes.
      if (result === "no work item" && feedback.bot && event.kind === "feedback") {
        return asContext(feedback.pull, note, result);
      }
      if (result !== "no work item" || event.kind === "feedback") return result;
    } else {
      await explain(() =>
        explainNotAllowed(
          harness,
          github,
          {
            thread: feedback.pull,
            author: feedback.author,
            pull: feedback.pull,
            writer: () => hasWriteAccess(feedback.author),
          },
          context,
        ),
      );
      if (event.kind === "feedback") {
        return asContext(
          feedback.pull,
          note,
          `ignored: author ${feedback.author} not in allow list`,
        );
      }
    }
  }
  if (event.kind === "feedback") return "ignored: no work item";
  // Write access counts only for a person not already on the list; a bot never gets it.
  const writer =
    config.allowWriters &&
    event.trigger.bot !== true &&
    !own(event.trigger.author) &&
    !config.allow.includes(event.trigger.author.toLowerCase())
      ? await hasWriteAccess(event.trigger.author)
      : false;
  const decision = decide({ ...event.trigger, writer }, config, botLogin);
  // Unaddressed messages first reach their existing subscribers; new work needs a written-rule judgment.
  if (
    (decision.act || decision.why === "no mention") &&
    !mentions(event.trigger.body, config.mention) &&
    !own(event.trigger.author) &&
    event.trigger.bot !== true &&
    (await admittedBy(event.trigger.author)) !== undefined
  ) {
    const existing = await dispatchWorkItem(
      harness,
      workItems,
      deps,
      config,
      event.trigger,
      githubGrant(
        event.trigger.author,
        config.allow.includes(event.trigger.author.toLowerCase()) ? "allow" : "writer",
      ),
      context,
      false,
    );
    if (existing !== "no work item") return `${existing}: on its own thread`;
    if (config.triage !== "off") {
      await harness.root(context);
      harness.resume();
      const offered = await harness.commit(
        (tx) =>
          workItems.offerAdmission(
            tx,
            {
              kind: "github",
              issue: event.trigger.issue,
              commentId: event.trigger.commentId,
              title: event.trigger.title,
              author: event.trigger.author,
              text: event.trigger.body,
              labels: [...event.trigger.labels],
            },
            config,
            config.triage !== "start" || config.record,
          ),
        context,
      );
      return offered ? "assessing" : "ignored: no enabled rules or duplicate";
    }
    return "skipped: no mention";
  }
  if (
    !decision.act &&
    decision.why === "not allowed" &&
    mentions(event.trigger.body, config.mention)
  ) {
    await explain(() =>
      explainNotAllowed(
        harness,
        github,
        {
          thread: event.trigger.issue,
          author: event.trigger.author,
          bot: event.trigger.bot === true,
          writer: () => hasWriteAccess(event.trigger.author),
        },
        context,
      ),
    );
  }
  if (!decision.act) {
    // An allowed person's words on a work item's own issue reach its worker without a mention, and resume it when it
    // ended; the worker decides whether they ask for anything. They open no item.
    if (decision.why === "no mention") {
      const result = await dispatchWorkItem(
        harness,
        workItems,
        deps,
        config,
        event.trigger,
        // The decision found the author allowed before it found no mention.
        githubGrant(
          event.trigger.author,
          config.allow.includes(event.trigger.author.toLowerCase()) ? "allow" : "writer",
        ),
        context,
        false,
      );
      return result === "no work item"
        ? `skipped: ${decision.reason}`
        : `${result}: on its own thread`;
    }
    // From someone who may not ask, a comment on a work item's issue or pull request is context.
    if (decision.why !== "not allowed") return `skipped: ${decision.reason}`;
    return asContext(
      event.trigger.issue,
      {
        key: `comment-${event.trigger.commentId}`,
        author: event.trigger.author,
        where: `on #${event.trigger.issue}`,
        text: event.trigger.body,
      },
      `skipped: ${decision.reason}`,
    );
  }
  const grant = githubGrant(event.trigger.author, decision.allowedBy, decision.label);
  const result = await dispatchWorkItem(
    harness,
    workItems,
    deps,
    config,
    event.trigger,
    grant,
    context,
  );
  return `${result}: ${decision.reason}`;
}
