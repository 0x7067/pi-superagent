import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type ConversationId,
  defineDoc,
  type Harness,
  type InputEntry,
  LiveDoc,
  type SubmissionId,
  type Tx,
  type UserInput,
} from "@earendil-works/pi-durable";

/**
 * Who asked, for the tools that act only on a person's word: the Worker verifies a person's identity (Cloudflare Access
 * or a device token), the session binds it to the submission their message made, and a tool reads it for the turn it
 * runs in. Scheduled instructions, trigger events and subagent reports carry none.
 */

/** The verified identity behind each person's submission, so a tool reads who asked in the turn it is part of. */
export type PromptIdentities = {
  /** Newest last; `key` is `<conversation id>:<request id>`. */
  entries: Array<{ key: string; identity: string }>;
};

/** The person submissions the session has seen. Scheduled instructions and subagent reports are never in it. */
export const PromptIdentitiesDoc = defineDoc<PromptIdentities>({
  kind: "app.prompt-identities",
  version: 1,
  scope: "session",
  initial: () => ({ entries: [] }),
  checkpointWhen: () => false,
});

const MAX_PROMPT_IDENTITIES = 200;
const identityKey = (conversationId: ConversationId, requestId: string): string =>
  `${conversationId}:${requestId}`;

/** Binds a verified identity to the submission with `requestId`. The first binding of a request stays. */
export async function recordPromptIdentity(
  tx: Tx,
  conversationId: ConversationId,
  requestId: string,
  identity: string,
): Promise<void> {
  const state = await tx.doc(PromptIdentitiesDoc);
  const key = identityKey(conversationId, requestId);
  if (state.entries.some((entry) => entry.key === key)) return;
  state.entries = [...state.entries, { key, identity }].slice(-MAX_PROMPT_IDENTITIES);
}

/**
 * Admits a person's prompt and binds its verified identity in one commit, so no turn runs between the two. A request
 * the conversation already has is not admitted again and binds nothing: an unbound submission stays unbound.
 */
export async function admitPrompt(
  harness: Harness,
  conversation: Conversation,
  prompt: {
    readonly content: UserInput;
    readonly requestId: string;
    /** What the transcript shows instead of the model's input, as a voice note's transcript and length. */
    readonly entry?: InputEntry;
  },
  identity: string | undefined,
  context: Context,
  admission?: { keep: boolean; prepare: (tx: Tx) => Promise<(id: SubmissionId) => Promise<void>> },
): Promise<SubmissionId> {
  harness.resume();
  return harness.commit(async (tx) => {
    const known = await tx.submissionByRequest(conversation.id, prompt.requestId);
    if (known) return known.id;
    const finish = await admission?.prepare(tx);
    const id = await conversation.submit(tx, {
      type: "input",
      content: prompt.content,
      requestId: prompt.requestId,
      ...(prompt.entry === undefined ? {} : { entry: prompt.entry }),
      // Queue behind a running turn instead of rejecting; the inbox places it after the current answer.
      whenBusy: "followUp",
      onAbort: admission?.keep === false ? "withdraw" : "keep",
    });
    await finish?.(id);
    if (identity !== undefined) {
      await recordPromptIdentity(tx, conversation.id, prompt.requestId, identity);
    }
    return id;
  }, context);
}

/**
 * The person whose message the calling turn is processing: the identity bound to every submission of the conversation's
 * current run. None when the run has no submission, any of them is not a person's, or they are different people.
 */
export async function personOfTurn(
  tx: Tx,
  conversationId: ConversationId,
): Promise<string | undefined> {
  const inputs = (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? [];
  if (inputs.length === 0) return undefined;
  const { entries } = await tx.doc(PromptIdentitiesDoc);
  const identities = new Set<string | undefined>();
  for (const id of inputs) {
    const requestId = (await tx.submission(id))?.requestId;
    identities.add(
      requestId === undefined
        ? undefined
        : entries.find((entry) => entry.key === identityKey(conversationId, requestId))?.identity,
    );
  }
  const [only] = identities;
  return identities.size === 1 ? only : undefined;
}
