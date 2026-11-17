/** A top-level channel message offered to triage: what a person wrote where the agent was not asked. */
export type SlackNote = {
  readonly channel: string;
  readonly ts: string;
  readonly text: string;
  readonly threadTs?: string;
  readonly author?: string;
  readonly user?: string;
};

/** What a proposal from a Slack message is known by, in the list and in `work_item_start`. */
export const slackProposalKey = (note: Pick<SlackNote, "channel" | "ts">): string =>
  `slack:${note.channel}:${note.ts}`;

const TITLE_MAX_CHARS = 80;

/** The title of a proposal: the message's first non-empty line, cut to a sensible length. */
export function slackProposalTitle(text: string): string {
  const line =
    text
      .split("\n")
      .find((candidate) => candidate.trim() !== "")
      ?.trim() ?? "";
  if (line === "") return "Slack message";
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1)}…` : line;
}
