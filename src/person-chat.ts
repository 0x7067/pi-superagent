import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type ConversationRecord,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";
import { sessionTitleFromAnswer, sessionTitleInstruction } from "./session-title.ts";
import { BACKGROUND, textOf } from "./subagents.ts";

const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** A title is a handful of words: a model answer longer than this is cut, not stored whole. */
const MAX_REQUEST_CHARACTERS = 2_000;

/**
 * A chat a person started in this repository's session: a conversation of their own, which no task owns and no work
 * item reports to. The document is the durable record of it, as ownership is the record of a task's conversation: the
 * session lists, opens and prompts a conversation because this document says a person started it.
 */
export const PersonChat = defineDoc<{
  /** Present on every chat a person started, and on no other conversation. */
  chat?: true;
  /** What the agent named the chat after its first message; absent until it is named. */
  title?: string;
}>({
  kind: "app.person-chat",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** The document kind that marks a chat a person started; the storage sweep reads it by name. */
export const PERSON_CHAT_KIND = "app.person-chat";

/**
 * Whether a conversation is a chat a person started in this session. It reads the document without touching it: a
 * `tx.doc` read would create an empty document on a conversation that is not a chat, and the sweep that removes the
 * chats an older version left relies on the document's presence alone.
 */
export const isChat = async (
  harness: Pick<Harness, "snapshot">,
  id: ConversationId,
  context: Context,
): Promise<boolean> => (await harness.snapshot(PersonChat, id, context))?.chat === true;

/**
 * Creates a chat of the person's own. The conversation is ownerless, so the session answers it as it answers the main
 * conversation, and the document marks it as a chat rather than a leftover that no task ever owned.
 */
export async function createChat(tx: Tx): Promise<ConversationRecord> {
  const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
  (await tx.doc(PersonChat, chat.id)).chat = true;
  return chat;
}

export type PersonChatTitles = {
  /** The extension holding the naming task; the main conversation and every chat select it. */
  readonly extension: Extension;
  /** Names a chat after its first message, once, and leaves every other conversation and every named chat alone. */
  name(
    harness: Harness,
    conversationId: ConversationId,
    request: string,
    context: Context,
  ): Promise<void>;
};

/**
 * The task that titles a chat: it names the chat after the message a person wrote first into it, once, and stores the
 * name where the session's list reads it. It runs on its own, asleep until the harness wakes it, so the message is
 * answered while the model titles the chat.
 */
export function createPersonChatTitles(repo?: string): PersonChatTitles {
  const NameChat = defineTask<
    { readonly request: string },
    { phase: "ask" } | { phase: "store"; title: string },
    null
  >({
    name: "app.name-chat",
    version: 1,
    initial: () => ({ phase: "ask" }),
    phases: {
      ask: async (task, runtime, context) => {
        // The model the chat's own agent uses names it. A title is a convenience: a chat whose request to the model
        // fails, or whose model is not configured, keeps no title and is named by its next message instead.
        let answer = "";
        try {
          const ref = (await runtime.agent(context)).model;
          const model =
            ref === undefined ? undefined : runtime.models.getModel(ref.provider, ref.modelId);
          if (model !== undefined) {
            answer = textOf(
              await runtime.models.completeSimple(
                model,
                {
                  systemPrompt: sessionTitleInstruction(repo),
                  messages: [
                    {
                      role: "user",
                      content: task.input.request.slice(0, MAX_REQUEST_CHARACTERS),
                      timestamp: Date.now(),
                    },
                  ],
                },
                { maxTokens: 40 },
              ),
            );
          }
        } catch {
          answer = "";
        }
        const title = sessionTitleFromAnswer(answer);
        if (title === "") {
          await runtime.commit(() => done, context);
          return;
        }
        await runtime.commit(
          () => ({ status: "running", checkpoint: { phase: "store", title } }),
          context,
        );
      },
      store: async (task, runtime, context) => {
        const { title } = task.state.checkpoint as { title: string };
        await runtime.commit(async (tx) => {
          (await tx.doc(PersonChat, runtime.conversationId)).title = title;
          return done;
        }, context);
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  return {
    extension: defineExtension({ name: "person-chat-titles", tasks: [NameChat] }),
    name: async (harness, conversationId, request, context) => {
      const chat = await harness.snapshot(PersonChat, conversationId, context);
      if (chat?.chat !== true || (chat.title ?? "").trim() !== "") return;
      await harness.commit(async (tx) => {
        const named = await tx.scanTasks({ conversationId, kind: NameChat.definition.name }, 1);
        if (named.items.length > 0) return;
        await tx.createTask(NameChat, { request }, { ...BACKGROUND, conversationId });
      }, context);
    },
  };
}
