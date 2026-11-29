// Forks: a message forked into a conversation of its own, named by the direction that opened it.
import { conversationState } from "../conversation-state.ts";
import { json, send, workspaceSockets, type Feature } from "../core.ts";
import { user } from "../entries.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";
import { view } from "./transcripts.ts";

/** The last fork the app asked for, as `/test/forked/<conversation>/<entry>/<direction>` reads it. */
let lastFork: { conversationId: number; entryId: number; direction: string } | undefined;

const forkReply = workspaceReplyFor("fork");

export const fork: Feature = {
  select() {
    lastFork = undefined;
  },
  commands: {
    async "fork.submit"(socket, command, result) {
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
        direction: command.direction,
      };
      const { forks } = conversationState(socket.data.workspace, socket.data.id);
      const request = JSON.stringify([
        command.requestId,
        command.conversationId,
        command.entryId,
        command.direction,
      ]);
      for (const [conversationId, fork] of forks) {
        if (fork.request === request) {
          send(
            socket,
            await forkReply(socket.data.workspace, "POST", { ...result, ok: true, conversationId }),
          );
          return;
        }
      }
      const forkedId = 901 + forks.size;
      const parent = view(socket, command.conversationId) as { entries?: { id: number }[] };
      const history = (parent.entries ?? []).filter((entry) => entry.id <= command.entryId);
      const nextEntry = Math.max(command.entryId, ...history.map((entry) => entry.id)) + 1;
      // The fork carries the history up to the message, then the person's direction as their message there.
      const title = command.direction.split("\n")[0]!.trim() || "Forked conversation";
      forks.set(forkedId, {
        title,
        request,
        parent: command.conversationId,
        entries: [...history, user(nextEntry, forkedId, `[kim]\n${command.direction}`)],
      });
      for (const peer of workspaceSockets(socket.data.workspace, socket.data.id))
        send(peer, {
          type: "conversation.created",
          conversation: {
            id: forkedId,
            forkParent: command.conversationId,
            owner: { conversationId: 1 },
            title,
          },
        });
      send(
        socket,
        await forkReply(socket.data.workspace, "POST", {
          ...result,
          ok: true,
          conversationId: forkedId,
        }),
      );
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
