// The chats a person keeps in the workspace: making a bot or a group of bots, renaming, archiving, pinning and
// deleting one, forking a conversation from a message, and searching them (src/person-chat.ts, src/fork.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Cursor,
  type EntryId,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { forkFromApp } from "../fork.ts";
import { listBots } from "../handoff.ts";
import { forgetSharedNotesOf } from "../memory.ts";
import {
  applyChatChange,
  createChat,
  isChat,
  PersonChat,
  releasePrimaryBot,
} from "../person-chat.ts";
import type { ChatManageAction } from "../protocol.ts";
import { liveDeliveries, stopDelivery } from "../schedule.ts";
import { searchConversations } from "../search.ts";
import { templateStore } from "../session-index.ts";
import { stopRunningSubagents } from "../subagents.ts";
import { CONVERSATION_PAGE_SIZE, type CommandHandlers, refuse, type SessionHost } from "./host.ts";

/** A conversation that was forked from `id`: what a chat's removal cannot take with it. */
async function forkedFrom(host: SessionHost, id: ConversationId): Promise<number | undefined> {
  return host.harness.commit(async (tx) => {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({}, CONVERSATION_PAGE_SIZE, cursor);
      for (const record of page.items) if (record.parent?.conversationId === id) return record.id;
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  }, BACKGROUND_CONTEXT);
}

/**
 * A person manages a chat they started: the name it shows, the two attributes of its row in the list, or its removal.
 * Only a chat of their own answers — the main chat, a retired work item's conversation, a subagent's conversation and
 * a fork all belong to something else, and none of the four verbs reaches them. A rename, an archive and a pin change
 * only this document; a delete stops what runs for the chat and asks for its rows to go.
 */
async function manageChat(
  host: SessionHost,
  socket: WebSocket,
  requestId: string,
  id: ConversationId,
  action: ChatManageAction,
): Promise<void> {
  const answer = (ok: boolean, message = ""): void => {
    host.send(
      socket,
      ok
        ? { type: "command.result", command: "conversation.manage", requestId, ok: true }
        : {
            type: "command.result",
            command: "conversation.manage",
            requestId,
            ok: false,
            error: { code: "refused", message },
          },
    );
  };
  const refuse = (message: string): void => answer(false, message);
  if (id === ROOT_CONVERSATION_ID) {
    refuse("The main chat cannot be renamed, archived, pinned or deleted.");
    return;
  }
  if (host.deleting(id)) {
    refuse("This chat is being deleted.");
    return;
  }
  const record = await host.harness.commit((tx) => tx.conversation(id), BACKGROUND_CONTEXT);
  // A chat of the person's own is an ownerless conversation this document marks as theirs. Everything else — a work
  // item's worker, a subagent, a fork, a search — is owned by the task that runs it, and stays out of reach.
  if (
    record === undefined ||
    record.owner !== undefined ||
    record.parent !== undefined ||
    !(await isChat(host.harness, id, BACKGROUND_CONTEXT))
  ) {
    refuse("Only a chat you started in this session can be managed.");
    return;
  }
  if (action.kind !== "delete") {
    const released = await host.harness.commit(async (tx) => {
      applyChatChange(await tx.doc(PersonChat, id), action, Date.now());
      return host.workspace !== undefined && action.kind === "archive" && action.archived
        ? await releasePrimaryBot(tx, id)
        : false;
    }, BACKGROUND_CONTEXT);
    if (released) await host.broadcastSessionSnapshot();
    answer(true);
    return;
  }
  // Deletion is permanent, so it is refused where it cannot be done rather than promised: a conversation forked from
  // this chat reads the history it would take away.
  const fork = await forkedFrom(host, id);
  if (fork !== undefined) {
    refuse(
      `A conversation forked from this chat (chat ${fork}) keeps reading its history, so this chat cannot be removed.`,
    );
    return;
  }
  // Everything still running for the chat stops first: its own turn and queued messages, then the subagents it
  // started. What a person asked for in a chat does not outlive the chat. A bot's deletion erases its routines and its
  // memory too (https://docs.x.ai/grok-bot/bots#delete-a-bot): its routines stop now, so none is delivered while its
  // rows wait for the restart, and the shared facts it saved leave the workspace's document. Its own memory is a
  // document of its conversation, and goes with the conversation's rows.
  const { children, routines } = await host.harness.commit(async (tx) => {
    await forgetSharedNotesOf(tx, id);
    if (host.workspace !== undefined) await releasePrimaryBot(tx, id);
    return {
      children: await stopRunningSubagents(tx, id),
      routines: await liveDeliveries(tx, id, true),
    };
  }, BACKGROUND_CONTEXT);
  for (const routine of routines) {
    if (!routine.cancelled) await stopDelivery(host.harness, routine, BACKGROUND_CONTEXT);
  }
  // A bot shared as a template takes the template with it, so its link stops working, as Grok Bot's deletion does.
  const shared = (await host.harness.snapshot(PersonChat, id, BACKGROUND_CONTEXT))?.shared;
  if (shared !== undefined) await templateStore(host.env).delete(shared);
  await (await host.harness.conversation(id, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
  for (const child of children)
    await (await host.harness.conversation(child, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
  await host.queueDeletion(id, { fromApp: true });
  // The row goes at once: its transcript is unreachable from here on, and the restart that removes it from storage
  // comes as soon as nothing else is running.
  await host.broadcastSessionSnapshot();
  answer(true);
}

export const chatCommands: Pick<
  CommandHandlers,
  "conversation.create" | "conversation.manage" | "fork.submit" | "session.search"
> = {
  "conversation.create": async (host, socket, command) => {
    // A bot of the person's own: no task, its own transcript, and the name and picture they gave it. With members it
    // is a group chat of those bots instead, each of which must be a bot of this workspace. The snapshot goes out
    // before the answer, so a client that opens the new bot finds it listed.
    if (command.members !== undefined) {
      const bots = new Set((await listBots(host.harness, BACKGROUND_CONTEXT)).map(({ id }) => id));
      const stranger = command.members.find((id) => !bots.has(id as ConversationId));
      if (stranger !== undefined) {
        refuse(
          host,
          socket,
          command,
          "refused",
          `Conversation ${stranger} is not a bot of this workspace.`,
        );
        return;
      }
    }
    const chat = await host.harness.commit(
      (tx) =>
        createChat(tx, {
          ...(command.name === undefined ? {} : { name: command.name }),
          ...(command.picture === undefined ? {} : { picture: command.picture }),
          ...(command.members === undefined
            ? {}
            : { members: command.members as ConversationId[] }),
        }),
      BACKGROUND_CONTEXT,
    );
    await host.broadcastSessionSnapshot();
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      conversationId: chat.id,
    });
  },
  "conversation.manage": async (host, socket, command) => {
    await manageChat(
      host,
      socket,
      command.requestId,
      command.conversationId as ConversationId,
      command.action,
    );
  },
  "fork.submit": async (host, socket, command) => {
    // A message of any of the session's conversations forks into a conversation of its own.
    const conversation = await host.requireConversation(command.conversationId as ConversationId);
    const connection = host.connection(socket);
    await host.arm({ ...host.harness.wake(), active: true });
    const forked = await forkFromApp(
      host.harness,
      {
        conversationId: conversation.id,
        entryId: command.entryId as EntryId,
        direction: command.direction,
        by: connection?.username ?? "Guest",
      },
      BACKGROUND_CONTEXT,
    );
    await host.arm({ ...host.harness.wake(), active: true });
    // Other open devices can enter the named branch before its first model response.
    await host.broadcastSessionSnapshot();
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      conversationId: forked.conversationId,
    });
  },
  "session.search": async (host, socket, command) => {
    // The same search the agent's `search_conversations` tool runs, asked for by a person.
    const found = await searchConversations(host.harness, command.term, BACKGROUND_CONTEXT);
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      matches: found.matches,
      ...(found.truncated ? { truncated: true } : {}),
    });
  },
};
