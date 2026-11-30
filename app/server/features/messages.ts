import { defaultBotPicture, MAIN_BOT_PICTURE } from "../../../src/bot-identity.ts";
// A person's message: prompt.submit, as the Worker takes one into a conversation, a group or a page's bot.
//   GET /test/prompt/<conversationId>/<encoded text>  200 only when the last prompt.submit says so.
//   GET /test/prompt-images/<n>                       200 only when the last prompt.submit carried n images.
import { conversationState } from "../conversation-state.ts";
import { json, send, sayInRow, sendWorkspaceSnapshot, type Feature } from "../core.ts";
import { append, assistant, image, stamp, user } from "../entries.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

import { embeddedPage } from "./library.ts";

const handBackReply = workspaceReplyFor("hand-back");

let lastPrompt: string | undefined;
let lastPromptImages = 0;

export const messages: Feature = {
  commands: {
    "prompt.submit"(socket, command, result) {
      if (command.content === "fail") {
        send(socket, {
          ...result,
          ok: false,
          error: { code: "busy", message: "The agent is busy." },
        });
        return;
      }
      const { personChats, deletedChats } = conversationState(
        socket.data.workspace,
        socket.data.id,
      );
      if (deletedChats.has(command.conversationId)) {
        // A chat a person removed takes no message: the session no longer holds it.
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
      if (typeof command.page === "string") {
        // As the Worker's admitPageMessage: the page's bot gets it, marked as from the page, whatever chat is open.
        const page = embeddedPage(socket, command.page);
        if (page === undefined) {
          send(socket, {
            ...result,
            ok: false,
            error: { code: "refused", message: "This page can no longer send its bot a message." },
          });
          return;
        }
        lastPrompt = `${page.conversationId}/page ${page.id}/${command.content}`;
        socket.data.next += 1;
        const at = Date.now();
        const author = socket.data.username;
        append(socket, page.conversationId, {
          id: 100 + socket.data.next,
          conversationId: page.conversationId,
          kind: "app.person-input",
          data: {
            author,
            text: command.content,
            images: [],
            at,
            page: { id: page.id, title: page.title },
          },
          model: [
            {
              role: "user",
              content: `[From the page ${page.id} "${page.title}", sent by ${author}]\n${command.content}`,
              timestamp: at,
            },
          ],
        });
        send(socket, { ...result, ok: true, conversationId: page.conversationId, submissionId: 1 });
        return;
      }
      lastPrompt = `${command.conversationId}/${command.content}`;
      lastPromptImages = Array.isArray(command.images) ? command.images.length : 0;
      socket.data.next += 1;
      const photos = Array.isArray(command.images) ? command.images : [];
      // An entry carries an image the way the Worker stores one: the person's words, then the image parts.
      const content: Parameters<typeof user>[2] =
        photos.length === 0
          ? command.content
          : [
              ...(command.content === "" ? [] : [{ type: "text" as const, text: command.content }]),
              ...photos.map((each: { type: string; data: string }) => image(each.data, each.type)),
            ];
      append(
        socket,
        command.conversationId,
        user(100 + socket.data.next, command.conversationId, content),
      );
      // s-said's Main answers in Markdown, and every client's row of it reads the answer's line, as plain text.
      if (socket.data.id === "s-said" && command.conversationId === 1) {
        append(
          socket,
          1,
          assistant(
            200 + socket.data.next,
            1,
            "**Shipped** the _fix_, see [the PR](https://x.example/9).",
          ),
        );
        sayInRow(socket, 1, "Shipped the fix, see the PR.");
        send(socket, { ...result, ok: true, submissionId: 1 });
        return;
      }
      // A group chat runs no agent: its first remaining bot answers in the group in its own name and picture, as post_to_group
      // writes it.
      const grouped = personChats.find(({ id }) => id === command.conversationId)?.members;
      if (grouped !== undefined) {
        const first = grouped.find((member) => !deletedChats.has(member));
        if (first === undefined) {
          send(socket, { ...result, ok: true, conversationId: command.conversationId });
          return;
        }
        const own = personChats.find(({ id }) => id === first);
        append(socket, command.conversationId, {
          id: 300 + socket.data.next,
          conversationId: command.conversationId,
          kind: "app.bot-post",
          data: {
            from: first,
            name: first === 1 ? "Main" : (own?.rename ?? own?.title ?? `Bot ${first}`),
            picture: first === 1 ? MAIN_BOT_PICTURE : (own?.picture ?? defaultBotPicture(first)),
            text: "I can take this one.",
            at: stamp(300),
          },
        });
        sayInRow(socket, command.conversationId, "I can take this one.");
        send(socket, { ...result, ok: true, conversationId: command.conversationId });
        return;
      }
      // A chat a person started is named after its first message, as the Worker's naming task titles it; a chat the
      // person named with words of their own keeps that name.
      const chat = personChats.find(({ id }) => id === command.conversationId);
      if (chat !== undefined && chat.title === "" && chat.rename === undefined) {
        // The first words of the message, as the Worker's naming task answers with a handful of them.
        chat.title = command.content.trim().split(/\s+/).slice(0, 3).join(" ");
        sendWorkspaceSnapshot(socket);
        append(socket, command.conversationId, assistant(200, command.conversationId, "On it."));
        sayInRow(socket, command.conversationId, "On it.");
      }
      const receipt = { ...result, ok: true, submissionId: 1 };
      if (command.content === "I'm done on your screen. Please continue.") {
        void handBackReply(socket.data.workspace, "POST", receipt).then((reply) =>
          send(socket, reply),
        );
        return;
      }
      send(socket, receipt);
    },
  },
  open: [
    (request, { url }) => {
      const prompted = /^\/test\/prompt\/(.+)$/.exec(url.pathname);
      if (prompted !== null && request.method === "GET") {
        const holds = lastPrompt === decodeURIComponent(prompted[1]!);
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
    (request, { url }) => {
      const counted = /^\/test\/prompt-images\/(\d+)$/.exec(url.pathname);
      if (counted !== null && request.method === "GET") {
        const holds = lastPromptImages === Number(counted[1]);
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
  ],
};
