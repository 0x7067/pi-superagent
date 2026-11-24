// The chats a person starts, names, labels, archives, pins, groups and removes, as the Worker's chat document keeps them.
// Chats: s-chats holds the main conversation, one call parked at the approvals gate (so Needs you shows) and
// `conversation.create`, which makes chat 40 onward; the first message in a chat titles it "Retry the deploy", as the
// Worker's naming task does.
// Details: s-details holds Main, a bot of the person's own, Research (chat 40, labelled Analyst), and a group of the
// two, Planning (chat 41). Main and Research each have a
// routine (Research's recurring, with two runs; Main's once), Research with a webhook routine, the Library of
// s-library, and Main's turn that hands the person the browser's screen. Its browser answers as the Worker's does:
import { send, sessionOf, sockets, type Feature } from "../core.ts";
import { forkedConversations } from "./fork.ts";

/** The chats a person removed for good here: their rows are gone, and nothing opens them. */
export const deletedChats = new Set<number>();
// The chats a person started in this run, as the Worker's own chat document keeps them: the name the agent gave, the
// name the person gave (which wins while it is set), and the two attributes of the row. A chat a person removed for
// good leaves this list, and nothing opens it again.
// The pictures a bot may wear and the one it wears until a person picks another, as src/protocol.ts gives them.
const BOT_PICTURES = ["🤖", "🦊", "🦉", "🐙", "🐝", "🌱", "🔭", "📚", "🧭", "🛠️", "🎨", "📈"];
const isBotPicture = (value: unknown): value is string =>
  typeof value === "string" && BOT_PICTURES.includes(value);
export const defaultBotPicture = (id: number): string =>
  BOT_PICTURES[1 + (id % (BOT_PICTURES.length - 1))]!;
export const personChats: {
  id: number;
  title: string;
  rename?: string;
  archived?: boolean;
  pinnedAt?: number;
  picture?: string;
  label?: string;
  members?: number[];
}[] = [];

export const chats: Feature = {
  select(scenario) {
    personChats.length = 0;
    // s-group-chat keeps a bot of the person's and a group of it with Main, where both answered.
    if (scenario === "s-group-chat")
      personChats.push(
        { id: 40, title: "Researcher", picture: "🔭" },
        { id: 41, title: "Launch", members: [1, 40] },
      );
    deletedChats.clear();
    // s-details: a bot of the person's own, labelled, with its routines, its webhook and its Library.
    if (scenario === "s-details")
      personChats.push(
        { id: 40, title: "", rename: "Research", label: "Analyst", picture: "🔭" },
        // A group of both bots, which has no screen of its own.
        { id: 41, title: "", rename: "Planning", members: [1, 40] },
      );
  },
  // A chat the person removed for good is gone; the rest carry the name they show and the attributes of their row.
  rows: () =>
    personChats
      .filter(({ id }) => !deletedChats.has(id))
      .map((chat) => {
        // The person's own name wins while it is set; an unnamed chat carries no title at all.
        const name = chat.rename ?? chat.title;
        return {
          id: chat.id,
          ...(name === "" ? {} : { title: name }),
          ...(chat.archived === true ? { archived: true } : {}),
          ...(chat.pinnedAt === undefined ? {} : { pinnedAt: chat.pinnedAt }),
          ...(chat.label === undefined ? {} : { label: chat.label }),
          // Every bot wears a picture: the one the person picked, or its own, as the Worker gives it. A group wears
          // its members instead.
          ...(chat.members === undefined
            ? { picture: chat.picture ?? defaultBotPicture(chat.id) }
            : { members: chat.members }),
        };
      }),
  commands: {
    "conversation.create"(socket, command, result) {
      // The Worker makes an ownerless conversation in the active workspace.
      if (!["s-chats", "s-long-repo", "s-new"].includes(socket.data.id)) {
        send(socket, {
          ...result,
          ok: false,
          error: { code: "refused", message: "This scenario holds no chat to start" },
        });
        return;
      }
      // A bot made with a name keeps it, as the person's own; one made without is named by its first message.
      const id = 40 + personChats.length;
      const name = typeof command.name === "string" ? command.name.trim().slice(0, 80) : "";
      // A group chat names its bots, as the Worker's document does.
      const members = Array.isArray(command.members) ? command.members.map(Number) : undefined;
      personChats.push({
        id,
        title: "",
        ...(name === "" ? {} : { rename: name }),
        ...(members === undefined ? {} : { members }),
      });
      for (const each of sockets)
        if (each.data.id === socket.data.id)
          send(each, { type: "session.snapshot", session: sessionOf(each) });
      send(socket, { ...result, ok: true, conversationId: id });
    },
    "conversation.manage"(socket, command, result) {
      // The four things a person may do to a chat of their own, as the Worker does them: the name the person's wins,
      // archive and pin are attributes of the row, and a delete is refused for a chat a fork still reads and removes the
      // chat otherwise. The Worker answers in words of its own when it refuses.
      const chat = personChats.find(({ id }) => id === command.conversationId);
      const refused = (message: string): void =>
        send(socket, { ...result, ok: false, error: { code: "refused", message } });
      if (chat === undefined || deletedChats.has(chat.id)) {
        refused("Only a chat you started in this session can be managed.");
        return;
      }
      const action = command.action as {
        kind: string;
        title?: string;
        archived?: boolean;
        pinned?: boolean;
        picture?: string;
        label?: string;
      };
      if (action.kind === "picture" && isBotPicture(action.picture)) {
        chat.picture = action.picture;
      } else if (action.kind === "label") {
        const label = String(action.label ?? "")
          .trim()
          .slice(0, 40);
        if (label === "") delete chat.label;
        else chat.label = label;
      } else if (action.kind === "rename") {
        const name = String(action.title ?? "")
          .trim()
          .slice(0, 80);
        if (name === "") {
          // Clearing the person's name hands the chat back to the agent, which names it again from the next message.
          delete chat.rename;
          chat.title = "";
        } else chat.rename = name;
      } else if (action.kind === "archive") {
        if (action.archived === true) chat.archived = true;
        else delete chat.archived;
      } else if (action.kind === "pin") {
        if (action.pinned === true) chat.pinnedAt = Date.now();
        else delete chat.pinnedAt;
      } else if (action.kind === "delete") {
        const fork = [...forkedConversations].find(([, each]) => each.parent === chat.id);
        if (fork !== undefined) {
          refused(
            `A conversation forked from this chat (chat ${fork[0]}) keeps reading its history, so this chat cannot be removed.`,
          );
          return;
        }
        deletedChats.add(chat.id);
      } else {
        refused("Only a chat you started in this session can be managed.");
        return;
      }
      for (const each of sockets)
        send(each, { type: "session.snapshot", session: sessionOf(each) });
      send(socket, { ...result, ok: true });
    },
  },
};
