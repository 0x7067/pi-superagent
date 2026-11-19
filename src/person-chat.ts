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

/** What a chat a person started keeps: the two names it can carry and the two attributes of its row. */
export type PersonChatValue = {
  /** Present on every chat a person started, and on no other conversation. */
  chat?: true;
  /** What the agent named the chat after its first message; absent until it is named. */
  title?: string;
  /** The name the person gave the chat. It wins over the agent's while it is set. */
  rename?: string;
  /** Present while the person archived the chat: it leaves the active list for the folded `Archived` section. */
  archived?: true;
  /** When the person pinned the chat, in Unix milliseconds: pinned chats sort above the rest, in this order. */
  pinnedAt?: number;
};

/**
 * A chat a person started in this repository's session: a conversation of their own, which no task owns and no work
 * item reports to. The document is the durable record of it, as ownership is the record of a task's conversation: the
 * session lists, opens and prompts a conversation because this document says a person started it, and the four things
 * a person may do to one — name it, archive it, pin it, remove it — are attributes of this document, not concepts of
 * their own.
 */
export const PersonChat = defineDoc<PersonChatValue>({
  kind: "app.person-chat",
  // Version 2 adds the person's own name for the chat and the two attributes of its row. A version 1 value is already
  // the shape this version stores: the added fields are absent there, never replaced.
  version: 2,
  migrate: (value): PersonChatValue => value as PersonChatValue,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** How long a name a person gives a chat may be: a name, not a paragraph. The list draws one line of it. */
export const MAX_CHAT_NAME_CHARACTERS = 80;

/**
 * The name the list and the conversation's heading show for a chat: the person's own while they set one, else the
 * agent's. Trimming is what makes an emptied field the same as a cleared one.
 */
export const chatName = (chat: PersonChatValue): string => (chat.rename ?? chat.title ?? "").trim();

/**
 * What a person asked for one of their chats. Renaming with empty words clears the name, which hands the chat back to
 * the agent: it names the chat again from the person's next message.
 */
export type ChatChange =
  | { readonly kind: "rename"; readonly title: string }
  | { readonly kind: "archive"; readonly archived: boolean }
  | { readonly kind: "pin"; readonly pinned: boolean };

/** Applies one change to a chat's document. What cannot be managed at all is the caller's check, not this one. */
export function applyChatChange(chat: PersonChatValue, change: ChatChange, now: number): void {
  switch (change.kind) {
    case "rename": {
      const name = change.title.trim().slice(0, MAX_CHAT_NAME_CHARACTERS);
      if (name !== "") {
        chat.rename = name;
        return;
      }
      // The person's name goes, and with it the agent's: the chat is unnamed until the agent names it again, which is
      // what clearing asks for. Nothing about the conversation itself changes.
      delete chat.rename;
      delete chat.title;
      return;
    }
    case "archive":
      if (change.archived) chat.archived = true;
      else delete chat.archived;
      return;
    case "pin":
      if (change.pinned) chat.pinnedAt = now;
      else delete chat.pinnedAt;
      return;
  }
}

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
 *
 * A chat the person named is theirs to name: the agent never replaces that name. A chat the person cleared is unnamed
 * again, and the next message names it again — a naming task that finished without a name is no answer for a message
 * that follows a clear.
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
      if (chat?.chat !== true || chatName(chat) !== "") return;
      await harness.commit(async (tx) => {
        // A naming task that has not finished names this chat. One that finished without leaving a name does not stop a
        // later message from naming it, which is what a person's own cleared name asks for.
        const named = await tx.scanTasks({ conversationId, kind: NameChat.definition.name }, 5);
        if (named.items.some(({ state }) => state.status !== "terminal")) return;
        await tx.createTask(NameChat, { request }, { ...BACKGROUND, conversationId });
      }, context);
    },
  };
}
