import type { Result, Sources } from "../app.contract.d.ts";
import {
  type CommandAcknowledgements,
  disconnected,
  type SocketReceipt,
  type ReceiptCommand,
} from "../shared/client/command-acknowledgements.ts";
import {
  BOT_PICTURE_CHOICES,
  MAX_BOT_LABEL_CHARACTERS,
  MAX_BOT_NAME_CHARACTERS,
  defaultBotPicture,
  isBotPicture,
  MAIN_BOT_NAME,
  MAIN_BOT_PICTURE,
} from "../shared/bot-identity.ts";
import {
  MAX_GROUP_BOTS,
  MAX_PROMPT_CHARACTERS,
  MIN_GROUP_BOTS,
  type ChatManageAction,
  type ConversationSummary,
  ROOT_CONVERSATION_ID,
} from "../shared/protocol.ts";

type Made = Result<"forkMessage">;
type CreateCommand = Extract<ReceiptCommand, { type: "conversation.create" }>;
type ConversationSession = {
  readonly acknowledgements: Pick<CommandAcknowledgements, "confirm" | "request">;
  readonly error: () => string | undefined;
};

/**
 * A conversation's label: "Chat" for the main conversation of a workspace (`inWorkspace`), where a person talks to the
 * agent; the name its first request gave a chat or a fork; else its place in the session.
 */
export const conversationLabel = (
  { id, owner, title }: ConversationSummary,
  inWorkspace: boolean,
): string => {
  if (id === ROOT_CONVERSATION_ID) return inWorkspace ? "Chat" : `Main conversation (id: ${id})`;
  // A chat a person started is named after its first message; one nobody has named yet reads "New bot".
  if (title !== undefined && title !== "") return title;
  if (owner === undefined) return inWorkspace ? "New bot" : `Conversation (id: ${id})`;
  return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
};

/** What a group chat's row draws where a bot draws its picture. */
type Row = Result<"follow">["rows"][number];

/**
 * Where a chat sorts among the person's own: pinned chats first, in the order they were pinned, then the rest newest
 * first. Unpinning puts a chat back where its id places it, and a change to another row moves nothing pinned.
 */
const chatOrder = (left: ConversationSummary, right: ConversationSummary): number => {
  if (left.pinnedAt !== undefined && right.pinnedAt !== undefined)
    return left.pinnedAt - right.pinnedAt;
  if (left.pinnedAt !== undefined) return -1;
  if (right.pinnedAt !== undefined) return 1;
  return right.id - left.id;
};

const GROUP_PICTURE = "👥";

/**
 * Stable sidebar list: Main, the primary bot, first, then the person's own bots, then the forks, then the archived
 * chats in a section folded under its own toggle.
 */
export const conversationRows = (
  conversations: readonly ConversationSummary[],
): { rows: Row[]; forks: Row[]; archivedRows: Row[] } => {
  const rows: Row[] = [];
  const forks: Row[] = [];
  const archived: Row[] = [];
  const main = conversations.find(({ id }) => id === ROOT_CONVERSATION_ID);
  if (main !== undefined) {
    // Main is the workspace's primary bot, with or without a repository: the person's first point of contact.
    // A row says one line of the last thing its bot said, as plain text, which the Worker lists with the row
    // (src/said.ts) and sends again whenever the bot says something.
    const phrase = main.said ?? "Ask it anything, or hand it a job";
    rows.push({
      id: main.id,
      kind: "chat",
      treeRoot: 0,
      branches: [],
      title: MAIN_BOT_NAME,
      phrase,
      saidId: main.saidId ?? 0,
      failed: main.failed === true,
      searchText: `${MAIN_BOT_NAME} main chat bot ${phrase}`.toLowerCase(),
      manageable: false,
      pinned: false,
      archived: false,
      picture: MAIN_BOT_PICTURE,
      group: false,
      label: "",
    });
  }
  // A chat a person started is a bot of their own: it keeps its own row under Main, wearing its picture, named by the
  // person or by the agent after its first message (a bot with no name yet reads "New bot"). A pinned
  // chat sorts above the rest, in the order it was pinned; an archived one leaves this list for the folded section of
  // its own, so a chat that is both pinned and archived reads there, and unarchiving restores its pinned place.
  const chats = conversations
    .filter(({ id, owner }) => id !== ROOT_CONVERSATION_ID && owner === undefined)
    .sort(chatOrder);
  for (const chat of chats) {
    // A group chat of bots is a chat of the person's too: it wears its bots' count where a bot wears its picture.
    const group = chat.members !== undefined;
    const title =
      chat.title === undefined || chat.title === ""
        ? group
          ? "New group"
          : "New bot"
        : chat.title;
    const phrase = chat.said ?? (group ? `${chat.members?.length ?? 0} bots` : "Give it its job");
    const row: Row = {
      id: chat.id,
      kind: "chat",
      treeRoot: 0,
      branches: [],
      title,
      phrase,
      saidId: chat.saidId ?? 0,
      failed: chat.failed === true,
      searchText: `${title} ${chat.label ?? ""} ${phrase} chat bot`.toLowerCase(),
      // The four things a person may do to a chat of their own reach this row and no other: the main chat and a fork
      // belong to the session and the task that owns them.
      manageable: true,
      pinned: chat.pinnedAt !== undefined,
      archived: chat.archived === true,
      picture: group ? GROUP_PICTURE : (chat.picture ?? defaultBotPicture(chat.id)),
      group,
      label: chat.label ?? "",
    };
    (row.archived ? archived : rows).push(row);
  }
  // A conversation a person forked from a message keeps a row of its own, named by the request that opened it, so a
  // person can open it again after leaving it. A subagent's conversation carries no such name and stays in Activity.
  for (const conversation of conversations) {
    if (conversation.title === undefined || conversation.owner === undefined) continue;
    const title = conversationLabel(conversation, true);
    const phrase = conversation.said ?? "Forked conversation";
    forks.push({
      id: conversation.id,
      kind: "fork",
      treeRoot: 0,
      branches: [],
      title,
      phrase,
      saidId: conversation.saidId ?? 0,
      failed: conversation.failed === true,
      searchText: `${title} ${phrase}`.toLowerCase(),
      manageable: false,
      pinned: false,
      archived: false,
      picture: "",
      group: false,
      label: "",
    });
  }
  const children = new Map<number, Row[]>();
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const visible = new Set([...rows, ...archived, ...forks].map((row) => row.id));
  for (const fork of forks.toSorted((left, right) => left.id - right.id)) {
    const source = byId.get(fork.id);
    let parent = source?.forkParent ?? source?.owner?.conversationId;
    // A subagent has no roster row. Attach its fork below the bot whose conversation owns it.
    const visited = new Set<number>();
    while (parent !== undefined && !visible.has(parent) && !visited.has(parent)) {
      visited.add(parent);
      parent = byId.get(parent)?.owner?.conversationId;
    }
    if (parent === undefined || !visible.has(parent)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(fork);
    children.set(parent, siblings);
  }
  for (const root of [...rows, ...archived]) {
    const pending = (children.get(root.id) ?? []).map((row) => ({ row, depth: 1 })).reverse();
    while (pending.length) {
      const { row, depth } = pending.pop()!;
      row.treeRoot = root.id;
      root.branches.push({ id: row.id, title: row.title, depth });
      for (const child of (children.get(row.id) ?? []).slice().reverse())
        pending.push({ row: child, depth: depth + 1 });
    }
  }
  return { rows, forks, archivedRows: archived };
};

const failed = (error: string): Made => ({ ok: false, conversationId: 0, error });

const madeOf = (
  receipt: SocketReceipt<"conversation.create" | "fork.submit">,
  sendError: () => string,
): Made => {
  if (!receipt.ok) {
    if ("reason" in receipt && receipt.reason === "not-sent") return failed(sendError());
    return failed(receipt.error.message);
  }
  return { ok: true, conversationId: receipt.conversationId ?? 0, error: "" };
};

/** Conversation operations wait for the Worker to confirm the change or assign a new conversation ID. */
export const conversationSources = (
  session: (scope: string) => ConversationSession | undefined,
): Pick<
  Sources,
  | "archiveChat"
  | "createChat"
  | "createGroupChat"
  | "deleteChat"
  | "forkMessage"
  | "labelChat"
  | "pictureChat"
  | "pinChat"
  | "renameChat"
  | "readBotProfile"
  | "readGroupBotLimits"
> => {
  let forkSessionId: string | undefined;
  const create = async (scope: string, command: CreateCommand): Promise<Result<"createChat">> => {
    const workspace = session(scope);
    if (workspace === undefined) return { scope, ...failed(disconnected().error) };
    const receipt = await workspace.acknowledgements.request(command);
    return { scope, ...madeOf(receipt, () => workspace.error() ?? disconnected().error) };
  };

  const manage = async (scope: string, conversationId: number, action: ChatManageAction) => {
    const reply = await (session(scope)?.acknowledgements.confirm({
      type: "conversation.manage",
      conversationId,
      action,
    }) ?? disconnected());
    return { scope, ...reply };
  };

  return {
    readGroupBotLimits: () => ({ minimum: MIN_GROUP_BOTS, maximum: MAX_GROUP_BOTS }),
    readBotProfile: () => ({
      nameCharacters: MAX_BOT_NAME_CHARACTERS,
      labelCharacters: MAX_BOT_LABEL_CHARACTERS,
      pictures: BOT_PICTURE_CHOICES.map((choice) => ({ ...choice })),
    }),
    renameChat: ([scope, conversationId, title]) =>
      manage(scope, conversationId, { kind: "rename", title }),
    archiveChat: ([scope, conversationId, archived]) =>
      manage(scope, conversationId, { kind: "archive", archived }),
    pinChat: ([scope, conversationId, pinned]) =>
      manage(scope, conversationId, { kind: "pin", pinned }),
    labelChat: ([scope, conversationId, label]) =>
      manage(scope, conversationId, { kind: "label", label }),
    pictureChat: ([scope, conversationId, picture]) =>
      isBotPicture(picture)
        ? manage(scope, conversationId, { kind: "picture", picture })
        : { scope, ok: false, error: "That picture is not one a bot can wear" },
    deleteChat: ([scope, conversationId]) => manage(scope, conversationId, { kind: "delete" }),
    createChat: ([scope, name]) => create(scope, { type: "conversation.create", name }),
    createGroupChat: ([scope, name, members]) =>
      create(scope, { type: "conversation.create", ...(name === "" ? {} : { name }), members }),
    forkMessage: async ([scope, conversationId, entryId, direction, draft]) => {
      const workspace = session(scope);
      if (workspace === undefined) return failed(disconnected().error);
      const wanted = direction.trim();
      if (wanted === "") return failed("Say what should be different before forking");
      if (wanted.length > MAX_PROMPT_CHARACTERS)
        return failed(
          `A direction cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`,
        );
      if (entryId < 1) return failed("That message cannot be forked");

      forkSessionId ??= crypto.randomUUID();
      const receipt = await workspace.acknowledgements.request({
        type: "fork.submit",
        conversationId,
        entryId,
        direction: wanted,
        requestId: `${forkSessionId}-${draft}`,
      });
      return madeOf(receipt, () => workspace.error() ?? "");
    },
  };
};
