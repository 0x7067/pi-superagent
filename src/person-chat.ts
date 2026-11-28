import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  defineDoc,
  defineExtension,
  defineTask,
  type Extension,
  type Harness,
  ROOT_CONVERSATION_ID,
  type Tx,
} from "@earendil-works/pi-durable";
import { parseModelRef } from "./model-ref.ts";
import {
  type BotPicture,
  defaultBotPicture,
  MAIN_BOT_NAME,
  MAIN_BOT_PICTURE,
  MAX_BOT_LABEL_CHARACTERS,
  MAX_BOT_NAME_CHARACTERS,
} from "./protocol.ts";
import { sessionTitleFromAnswer, sessionTitleInstruction } from "./session-title.ts";
import { BACKGROUND, textOf } from "./subagents.ts";

/**
 * The agent of a bot made from a template (ADR 0001, "A template is how a bot starts"): names, as pi-durable stores a
 * conversation's agent (`AgentState`), of extensions and tools the app already registers. Each field narrows or
 * replaces the main agent's own; an absent one keeps it. The chat itself, the workspace's apps and the approvals gate
 * stay in every bot (src/chat.ts).
 */
export type BotAgent = {
  /** The main agent's extensions this bot selects, by name. */
  readonly extensions?: string[];
  /** The main agent's tools this bot enables, by name. */
  readonly tools?: string[];
  /** `<provider>/<model id>`, as `MAIN_MODEL` names one. */
  readonly model?: string;
  /** Rendered after the extensions' sections, as pi-durable renders `AgentState.instructions`. */
  readonly instructions?: string;
};

/** How many extensions or tools an agent may name, and how long its instructions may be. */
export const MAX_AGENT_NAMES = 200;
export const MAX_AGENT_INSTRUCTIONS = 4_000;

/**
 * A stored agent, read back, or `undefined` when it does not hold together. A name that is no string is left out, which
 * only narrows what the bot runs; anything else that is wrong rejects the agent whole, never widening it to the main one.
 */
export function parseBotAgent(value: unknown): BotAgent | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const names = (list: unknown): string[] | undefined =>
    Array.isArray(list)
      ? list.filter((name): name is string => typeof name === "string").slice(0, MAX_AGENT_NAMES)
      : undefined;
  const extensions = names(v.extensions);
  const tools = names(v.tools);
  if (v.extensions !== undefined && extensions === undefined) return undefined;
  if (v.tools !== undefined && tools === undefined) return undefined;
  if (
    v.model !== undefined &&
    (typeof v.model !== "string" || parseModelRef(v.model) === undefined)
  )
    return undefined;
  if (
    v.instructions !== undefined &&
    (typeof v.instructions !== "string" || v.instructions.length > MAX_AGENT_INSTRUCTIONS)
  )
    return undefined;
  return {
    ...(extensions === undefined ? {} : { extensions }),
    ...(tools === undefined ? {} : { tools }),
    ...(v.model === undefined ? {} : { model: v.model }),
    ...(v.instructions === undefined ? {} : { instructions: v.instructions }),
  };
}

const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** A title is a handful of words: a model answer longer than this is cut, not stored whole. */
const MAX_REQUEST_CHARACTERS = 2_000;

/**
 * What a chat a person started keeps: the two names it can carry, the two attributes of its row, and the identity that
 * makes it a bot (ADR 0001, "A bot is a chat a person keeps"): its picture and the template it started from.
 */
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
  /** The bot's picture. A chat an older version made has none and shows `defaultBotPicture` of its id. */
  picture?: BotPicture;
  /** The bot's label: its role in a few words, which the person gave it, shown under its name. Absent while it has none. */
  label?: string;
  /** The template the bot started from; absent for the general bot, which is the default template. */
  template?: string;
  /**
   * The agent the bot's template gave it, kept with the bot as the rest of the template is: the bot runs it, and each
   * open of the session configures the bot with it again when its stored agent differs. Absent, the main agent.
   */
  agent?: BotAgent;
  /**
   * Present on a group chat (src/group.ts): the bots that talk in it with the person. A group is a chat a person keeps,
   * not a bot: it has no picture of its own, no memory and no agent that answers.
   */
  members?: number[];
  /** The code of the template this bot was shared as: sharing again updates it, and deleting the bot deletes it. */
  shared?: string;
};

/** The name, picture and template a new bot starts with: each optional, since a bot can be made with none of them. */
export type BotIdentity = {
  readonly name?: string;
  readonly picture?: BotPicture;
  readonly template?: string;
  /** The agent its template gives it; absent, the main agent. */
  readonly agent?: BotAgent;
  /** A group chat's bots: present only on a group. */
  readonly members?: readonly ConversationId[];
};

/** The picture a bot shows: the one it was given, or its own default. */
export const pictureOf = (chat: PersonChatValue, id: ConversationId): BotPicture =>
  chat.picture ?? defaultBotPicture(id);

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

/** A person's choice of which bot represents the workspace. Without a choice, Main is primary. */
export const PrimaryBot = defineDoc<{ conversationId?: ConversationId }>({
  kind: "app.primary-bot",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => false,
});

/** Hiding or deleting the selected bot returns the role to Main. */
export async function releasePrimaryBot(tx: Tx, conversationId: ConversationId): Promise<boolean> {
  const primary = await tx.doc(PrimaryBot);
  if (primary.conversationId !== conversationId) return false;
  delete primary.conversationId;
  return true;
}

/** How long a name a person gives a chat may be: a name, not a paragraph. The list draws one line of it. */
export const MAX_CHAT_NAME_CHARACTERS = MAX_BOT_NAME_CHARACTERS;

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
  | { readonly kind: "picture"; readonly picture: BotPicture }
  | { readonly kind: "label"; readonly label: string }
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
    case "picture":
      chat.picture = change.picture;
      return;
    case "label": {
      // Empty words take the label away: the bot shows none until it is given another.
      const label = change.label.trim().slice(0, MAX_BOT_LABEL_CHARACTERS);
      if (label !== "") chat.label = label;
      else delete chat.label;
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

/** The main chat and task-owned conversations belong to the workspace by their records. */
export const isRootOrTaskOwned = ({
  id,
  owner,
}: Pick<ConversationRecord, "id" | "owner">): boolean =>
  id === ROOT_CONVERSATION_ID || owner !== undefined;

/** Read the metadata of a chat a person started without creating a marker on any other conversation. */
export async function readPersonChat(
  harness: Pick<Harness, "snapshot">,
  id: ConversationId,
  context: Context,
): Promise<PersonChatValue | undefined> {
  const chat = await harness.snapshot(PersonChat, id, context);
  return chat?.chat === true ? chat : undefined;
}

export const isChat = async (
  harness: Pick<Harness, "snapshot">,
  id: ConversationId,
  context: Context,
): Promise<boolean> => (await readPersonChat(harness, id, context)) !== undefined;

export type Bot = {
  readonly id: ConversationId;
  readonly name: string;
  readonly picture: BotPicture;
};

async function* workspaceChats(harness: Harness, context: Context) {
  const records = await harness.commit(async (tx) => {
    const chats: ConversationRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, 200, cursor);
      for (const record of page.items) {
        if (!isRootOrTaskOwned(record)) chats.push(record);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return chats;
  }, context);
  for (const record of records) {
    const chat = await readPersonChat(harness, record.id, context);
    if (chat !== undefined) yield { record, chat };
  }
}

/** Main and the active individual bots available to receive messages. */
export async function listContactableBots(harness: Harness, context: Context): Promise<Bot[]> {
  const bots: Bot[] = [
    { id: ROOT_CONVERSATION_ID, name: MAIN_BOT_NAME, picture: MAIN_BOT_PICTURE },
  ];
  for await (const {
    record: { id },
    chat,
  } of workspaceChats(harness, context)) {
    if (chat.archived === true || chat.members !== undefined) continue;
    bots.push({ id, name: chatName(chat) || `Chat ${id}`, picture: pictureOf(chat, id) });
  }
  return bots;
}

/** Main and the chats that retain workspace configuration, including archived chats and groups. */
export async function listConfiguredChatIds(
  harness: Harness,
  context: Context,
): Promise<ConversationId[]> {
  const ids = [ROOT_CONVERSATION_ID];
  for await (const { record } of workspaceChats(harness, context)) {
    if (record.parent === undefined) ids.push(record.id);
  }
  return ids;
}

/**
 * Creates a bot: a chat of the person's own. The conversation is ownerless, so the session answers it as it answers the
 * main conversation, and the document marks it as a chat rather than a leftover that no task ever owned. A name given
 * here is the person's (`rename`), so the agent never renames it; without one the agent names it after its first
 * message. Every bot gets a picture, its own default when none is given. The conversation starts on the main agent; a
 * template's agent is recorded here, and the caller that holds the agent's composition configures the bot with it.
 */
export async function createChat(tx: Tx, identity: BotIdentity = {}): Promise<ConversationRecord> {
  const chat = await tx.createConversation({ ownership: { kind: "ownerless" } });
  const doc = await tx.doc(PersonChat, chat.id);
  doc.chat = true;
  const name = (identity.name ?? "").trim().slice(0, MAX_CHAT_NAME_CHARACTERS);
  if (name !== "") doc.rename = name;
  doc.picture = identity.picture ?? defaultBotPicture(chat.id);
  if (identity.template !== undefined) doc.template = identity.template;
  // A document holds arrays of its own.
  if (identity.agent !== undefined) doc.agent = structuredClone(identity.agent);
  if (identity.members !== undefined) doc.members = [...identity.members];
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
      const chat = await readPersonChat(harness, conversationId, context);
      if (chat === undefined || chatName(chat) !== "") return;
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
