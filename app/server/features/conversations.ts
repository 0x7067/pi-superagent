// The session's conversations: the rows a scenario lists, what a conversation holds when it is opened or paged, and
// search across them.
//   GET /test/opened/<conversationId>                 200 only when the last conversation.open names it.
import { defaultBotPicture } from "../../../src/bot-identity.ts";
import { conversationState } from "../conversation-state.ts";
import { json, send, workspaceSockets, type Feature, type Socket } from "../core.ts";
import { append, assistant, range, stamp, user } from "../entries.ts";
import { MANY_SCENARIO } from "./many-bots.ts";
import { view } from "./transcripts.ts";

let lastOpened: number | undefined;

const owned = (ids: number[]): { id: number; owner?: { conversationId: number } }[] =>
  ids.map((each) => (each === 1 ? { id: 1 } : { id: each, owner: { conversationId: 1 } }));

/**
 * The session's conversations as the Worker lists them: the main one, the bots a person made (`botsOf`), and the
 * others each owned by a task of it. A session with the activity graph lists the conversations its tasks work in (5
 * to 9), as the Worker does.
 */
type ConversationRow = {
  id: number;
  owner?: { conversationId: number };
  forkParent?: number;
  title?: string;
  picture?: string;
};

/** The bots a scenario keeps besides Main, by conversation: chats a person made, each with the name it carries. */
const botsOf = (id: string): Readonly<Record<number, string>> =>
  id === "s-activity" || id === "s-busy"
    ? { 5: "Fix login redirect", 7: "Tidy the docs", 8: "Rate limit", 9: "Bump the dependencies" }
    : id === "s-shot"
      ? { 2: "Free the runner's disk" }
      : id === "s-multi"
        ? { 2: "Answer the second question" }
        : id === "s-said"
          ? { 2: "Release notes" }
          : id === "s-failed-hidden"
            ? { 2: "Deploy" }
            : {};

const conversationsOf = (socket: Socket): ConversationRow[] => {
  const { id, workspace } = socket.data;
  const { forks } = conversationState(workspace, id);
  // A busy session's six pieces of work: four bots' conversations, a subagent's, and the one a second subagent takes
  // at the last step.
  const ids =
    id === "s-busy"
      ? [1, 5, 6, 7, 8, 9, 10]
      : id === "s-shot"
        ? [1, 2, 3, 4, 5, 6, 7, 8, 9]
        : id === "s-activity"
          ? [1, 5, 6, 7, 8, 9]
          : id === "s-fork"
            ? [1, 2, 4]
            : ["s-multi", "s-quiet", "s-people", "s-said", "s-failed-hidden"].includes(id)
              ? [1, 2]
              : [1];
  const bots = botsOf(id);
  // A conversation a fork made is listed with the name its first request gave it, as the Worker lists one.
  return [
    ...(id === "s-fork-tree"
      ? [
          { id: 41, title: "Editorial desk", picture: "📚" },
          { id: 42, title: "Short edition", owner: { conversationId: 1 }, forkParent: 41 },
          { id: 43, title: "Weekend edition", owner: { conversationId: 1 }, forkParent: 42 },
        ]
      : []),
    ...owned(id === MANY_SCENARIO ? [1, 31] : ids).map((row) =>
      bots[row.id] === undefined
        ? row
        : { id: row.id, title: bots[row.id], picture: defaultBotPicture(row.id) },
    ),
    ...[...forks].map(([forked, fork]) => ({
      id: forked,
      forkParent: fork.parent,
      owner: { conversationId: 1 },
      title: fork.title,
    })),
  ];
};

/** One line of the last thing each bot said, as plain text, as the Worker lists it with the bot's row. */
const SAID: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  "s-said": {
    1: "Deployed to staging, see the notes.",
    2: "Release notes v2 is ready: fixes and features.",
  },
  "s-many": { 1: "Started a bot for it, Rate limit." },
};

const emptySearchWorkspaces = new Set<string>();

export const conversations: Feature = {
  select() {
    emptySearchWorkspaces.clear();
  },
  rows: (socket: Socket) =>
    conversationsOf(socket).map((row) => {
      const said = SAID[socket.data.id]?.[row.id];
      // A failed run lists its bot's row as failed, as the Worker lists it (src/row-failure.ts).
      // A bot the person hid from lists whose run failed: it keeps the failure to All bots.
      const hidden = socket.data.id === "s-failed-hidden" && row.id === 2;
      const failed = (socket.data.id === "s-failed" && row.id === 1) || hidden;
      return {
        ...row,
        ...(said === undefined ? {} : { said }),
        ...(failed ? { failed } : {}),
        ...(hidden ? { archived: true } : {}),
      };
    }),
  connected(socket: Socket) {
    if (socket.data.id === "s-page-lost" && socket.data.connection > 1) {
      const session = conversationState(socket.data.workspace, socket.data.id);
      const held = session.heldHistory;
      // The stale reply is for the reconnect after the first socket has closed.
      if (
        held !== undefined &&
        ![...workspaceSockets(socket.data.workspace, socket.data.id)].some(
          (peer) => peer.data.connection === held.connection && peer.readyState === WebSocket.OPEN,
        )
      ) {
        send(socket, {
          ...held.receipt,
          ok: true,
          page: { items: [user(2, 1, "Stale reply")] },
        });
        delete session.heldHistory;
      }
    }
    // Session s-alpha streams one more answer once connected.
    if (socket.data.id === "s-alpha")
      append(
        socket,
        1,
        assistant(
          4,
          1,
          "The runner now keeps 40 GB free, and last night's export finished in 12 minutes.",
        ),
      );
    // The session `s-closing` loses its connection once it has said its piece.
    if (socket.data.id === "s-closing") setTimeout(() => socket.close(1001, "going away"), 200);
  },
  commands: {
    "session.search"(socket, command, result) {
      if (emptySearchWorkspaces.has(socket.data.workspace)) {
        send(socket, { ...result, ok: true, matches: [] });
        return;
      }
      // "disk" is found twice, "many" in more messages than are listed, "broken" fails, anything else is in no message.
      const term = String(command.term).toLowerCase();
      if (term === "broken") {
        send(socket, { ...result, ok: false, error: { code: "failed", message: "Search failed" } });
      } else {
        const matches =
          term === "disk" || term === "many"
            ? [
                {
                  conversationId: 1,
                  entryId: 2,
                  role: "user",
                  author: "kim",
                  snippet: "Is the disk fix in?",
                  at: 1_700_000_000_000,
                },
                {
                  conversationId: 2,
                  entryId: 4,
                  role: "assistant",
                  snippet: "…free the runner's disk before the export…",
                  at: 1_699_900_000_000,
                },
              ]
            : term === "ancient"
              ? [
                  {
                    conversationId: 1,
                    entryId: 10,
                    role: "user",
                    author: "kim",
                    snippet: "Question 10 (ancient)",
                    at: stamp(10),
                  },
                ]
              : term === "ghost"
                ? [
                    {
                      conversationId: 1,
                      entryId: 1,
                      role: "user",
                      author: "kim",
                      snippet: "Vanished ghost entry",
                      at: stamp(1),
                    },
                  ]
                : term === "needle"
                  ? [
                      {
                        conversationId: 1,
                        entryId: 23,
                        role: "assistant",
                        snippet: "Found the needle.",
                        at: stamp(23),
                      },
                    ]
                  : [];
        send(socket, {
          ...result,
          ok: true,
          matches,
          ...(term === "many" ? { truncated: true } : {}),
        });
      }
      return;
    },
    "conversation.entries"(socket, command, result) {
      if (socket.data.id === "s-page-lost" && socket.data.connection === 1 && command.limit !== 1) {
        conversationState(socket.data.workspace, socket.data.id).heldHistory = {
          connection: socket.data.connection,
          receipt: result,
        };
        return;
      }
      // A page of the stored entries in the range asked for, as many as the limit allows.
      const maxStored = socket.data.id === "s-deep-history" ? 125 : 21;
      const from = Math.max(2, command.minEntryId ?? 2);
      const to = Math.min(maxStored, command.maxEntryId ?? maxStored);
      const all = from > to ? [] : range(from, to);
      const ordered = command.order === "ascending" ? all : all.reverse();
      const items = ordered.slice(0, command.limit);
      send(socket, {
        ...result,
        ok: true,
        page: { items, ...(ordered.length > items.length ? { next: { more: true } } : {}) },
      });
    },
    "conversation.open"(socket, command, result) {
      const { deletedChats } = conversationState(socket.data.workspace, socket.data.id);
      if (deletedChats.has(command.conversationId)) {
        // A chat a person removed is gone: its transcript is unreachable, as the Worker's own removal leaves it.
        send(socket, {
          ...result,
          ok: false,
          error: {
            code: "command_failed",
            message: `Conversation ${command.conversationId} does not exist`,
          },
        });
        return;
      }
      lastOpened = command.conversationId;
      send(socket, {
        type: "conversation.view",
        conversationId: command.conversationId,
        view: view(socket, command.conversationId),
      });
      send(socket, { ...result, ok: true });
    },
  },
  open: [
    (request, { url }) => {
      const emptySearch = /^\/test\/search\/empty\/([^/]+)$/.exec(url.pathname);
      if (request.method === "POST" && emptySearch?.[1] !== undefined) {
        emptySearchWorkspaces.add(decodeURIComponent(emptySearch[1]));
        return json({ ok: true });
      }
      const opened = /^\/test\/opened\/(\d+)$/.exec(url.pathname);
      if (opened !== null && request.method === "GET") {
        const holds = lastOpened === Number(opened[1]);
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
};
