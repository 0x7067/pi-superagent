import type { Context } from "@earendil-works/chord/context";
import { str, obj } from "@earendil-works/pi-schema";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryRecord,
  type HookApi,
  LiveDoc,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { speaker } from "./group.ts";
import { BOT_POST_KIND, botPost, type BotPost, isOwnReply, REPLY_TOOL_NAME } from "./protocol.ts";

export { REPLY_TOOL_NAME };

/**
 * A bot speaks to a person through `reply`, as DeepSeek's agent does through its reply tool (prompts/replies.md): what
 * the person reads is the bot's replies, a conversation of its own, and the session's assistant text and tool calls
 * are the bot's work, folded under them. A reply is an `app.bot-post` entry in the bot's own conversation, the entry a
 * group's post already is, written as a display-only submission so it shows while the run goes on. A turn that sent
 * none reads as before: its answer is the message (src/client/session-state.ts).
 */
/** How many replies one run sends: an acknowledgement, a question or a result, not a stream of them. */
export const MAX_REPLIES_PER_RUN = 3;

/**
 * Which calls of a bot's current run replied, so a replay counts and sends each one once. `run` names the run by its
 * first entry, which stays while each tool round hands the run to a new generation task (`LiveRun.taskId`); a run that
 * lacks one is named by its generation.
 */
const RepliesSent = defineDoc<{ run?: string; calls: number[] }>({
  kind: "app.replies-sent",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ calls: [] }),
  checkpointWhen: () => false,
});

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** `reply:<conversation>:<call>`: one call's reply, admitted once however often the call runs. */
const replyRequestId = (conversationId: number, taskId: number): string =>
  `reply:${conversationId}:${taskId}`;

/** Whether the run was opened by a group's message: its answer belongs in the group, through `post_to_group`. */
async function groupRun(
  api: Parameters<ToolRegistration["execute"]>[1],
  context: Context,
): Promise<boolean> {
  const inputs = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs ?? [];
  if (inputs.length === 0) return false;
  return api.commit(async (tx) => {
    for (const input of inputs)
      if (((await tx.submission(input))?.requestId ?? "").startsWith("group:")) return true;
    return false;
  }, context);
}

export const replyTool: ToolRegistration = {
  name: REPLY_TOOL_NAME,
  description:
    "Send the person a message: the only words of yours they read. Write it for them, complete and short, in Markdown. " +
    "Reply when you have a result, need their decision, cannot finish, or confirm a request once (a question goes " +
    "through `ask` where you have it); your other text is " +
    `your own working notes, which they do not read. At most ${MAX_REPLIES_PER_RUN} replies in one turn.`,
  parameters: obj({
    message: str({ minLength: 1, maxLength: 20_000, description: "What the person reads" }),
  }),
  replay: "safe",
  execute: async (args: { readonly message: string }, api, context) => {
    const conversation = await api.conversation(api.conversationId, context);
    if (conversation === undefined) return text("Not sent: this conversation is gone.");
    if (await groupRun(api, context))
      return text("Not sent: a group's message opened this turn; answer it with post_to_group.");
    const counted = await api.commit(async (tx) => {
      const sent = await tx.doc(RepliesSent, api.conversationId);
      const live = (await tx.doc(LiveDoc, api.conversationId)).run;
      const run = live?.first === undefined ? `task:${live?.taskId ?? 0}` : `first:${live.first}`;
      if (sent.run !== run) {
        sent.run = run;
        sent.calls = [];
      }
      if (!sent.calls.includes(api.taskId)) sent.calls = [...sent.calls, api.taskId];
      return sent.calls.indexOf(api.taskId) < MAX_REPLIES_PER_RUN;
    }, context);
    if (!counted) return text(`Not sent: one turn sends at most ${MAX_REPLIES_PER_RUN} replies.`);
    const me = await speaker(api, api.conversationId as ConversationId, context);
    await conversation.submit(
      {
        type: "write",
        requestId: replyRequestId(api.conversationId, api.taskId),
        entry: {
          kind: BOT_POST_KIND,
          data: {
            from: api.conversationId,
            name: me.name,
            picture: me.picture,
            text: args.message,
            at: api.now(),
          },
        },
      },
      context,
    );
    return text("Sent.");
  },
};

/** The replies a conversation's own bot sent among these entries, oldest first. */
export const ownReplies = (entries: readonly EntryRecord[]): BotPost[] =>
  entries.flatMap((entry) => {
    const posted = isOwnReply(entry) ? botPost(entry) : undefined;
    return posted === undefined ? [] : [posted];
  });

/** The replies the bot sent from entry `first` on, read page by page. */
export async function repliesSince(
  api: Pick<HookApi, "entries">,
  first: number,
  context: Context,
): Promise<BotPost[]> {
  const replies: BotPost[] = [];
  let cursor: Cursor | undefined;
  do {
    // An entries scan reads newest first unless asked otherwise.
    const page = await api.entries(
      { minEntryId: first as never, order: "ascending" },
      50,
      cursor,
      context,
    );
    replies.push(...ownReplies(page.items));
    cursor = page.next;
  } while (cursor !== undefined);
  return replies;
}
