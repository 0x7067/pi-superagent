// Forks: a message forked into a conversation of its own, named by the direction that opened it.
import { json, send, type Feature } from "../core.ts";
import { user } from "../entries.ts";
import { forkedViews, view } from "./transcripts.ts";

/** The last fork the app asked for, as `/test/forked/<conversation>/<entry>/<direction>` reads it. */
let lastFork: { conversationId: number; entryId: number; direction: string } | undefined;
/** The conversations a fork made, with the name their first request gave them and the chat they were forked from. */
export const forkedConversations = new Map<number, { title: string; parent: number }>();
let forkSeq = 0;

export const fork: Feature = {
  select() {
    lastFork = undefined;
    forkedViews.clear();
    forkedConversations.clear();
    forkSeq = 0;
  },
  commands: {
    "fork.submit"(socket, command, result) {
      if (command.direction === "fail") {
        // What the server refuses: a fork it cannot make says why, in the app's own error line.
        send(socket, {
          ...result,
          ok: false,
          error: { code: "not_forkable", message: "That message cannot be forked." },
        });
        return;
      }
      lastFork = {
        conversationId: command.conversationId,
        entryId: command.entryId,
        kind: command.kind,
        direction: command.direction,
      };
      forkSeq += 1;
      const forkedId = 900 + forkSeq;
      const parent = view(socket, command.conversationId) as { entries?: { id: number }[] };
      const history = (parent.entries ?? []).filter((entry) => entry.id <= command.entryId);
      const nextEntry = Math.max(command.entryId, ...history.map((entry) => entry.id)) + 1;
      // The fork carries the history up to the message, then the person's direction as their message there.
      forkedViews.set(forkedId, [
        ...history,
        user(nextEntry, forkedId, `[kim]\n${command.direction}`),
      ]);
      // A message forks into a conversation of its own, named by the direction that opened it. The chat it was forked from keeps it: the fork reads that chat's history, so the chat cannot go.
      const title = command.direction.split("\n")[0]!.trim() || "Forked conversation";
      forkedConversations.set(forkedId, { title, parent: command.conversationId });
      send(socket, {
        type: "conversation.created",
        conversation: {
          id: forkedId,
          forkParent: command.conversationId,
          owner: { conversationId: 1 },
          title,
        },
      });
      send(socket, { ...result, ok: true, conversationId: forkedId });
    },
  },
  open: [
    (request, { url }) => {
      // The last fork the app asked for, as conversation/entry/kind/direction.
      const forked = /^\/test\/forked\/(.+)$/.exec(url.pathname);
      if (forked !== null && request.method === "GET") {
        const asked = decodeURIComponent(forked[1]!);
        const holds =
          lastFork !== undefined &&
          asked === `${lastFork.conversationId}/${lastFork.entryId}/${lastFork.direction}`;
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
};
