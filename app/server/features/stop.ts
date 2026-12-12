// Stop from the open chat: conversation.stop ends the scenario's running turn as an abort, and hands back the
// waiting messages the view was showing, so the composer can hold them unsent.
//   GET /test/received/conversation.stop/<n>   how many stop commands the fixture read.
import { isRecord } from "../../../src/record.ts";
import { send, type Feature, type Socket } from "../core.ts";
import { clearStoppedTurns, markTurnStopped, view } from "./transcripts.ts";

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .filter((text) => text !== "")
    .join("\n");
};

const imagesOf = (content: unknown): { type: string; data: string }[] => {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    isRecord(part) &&
    part.type === "image" &&
    typeof part.mimeType === "string" &&
    typeof part.data === "string"
      ? [{ type: part.mimeType, data: part.data }]
      : [],
  );
};

/** The person's waiting messages in the view, writes left out: what Stop puts back in the composer. */
const returnedFrom = (docs: Record<string, unknown>) => {
  const inbox = docs["pi.inbox"];
  if (!isRecord(inbox) || !Array.isArray(inbox.items)) return [];
  return inbox.items.flatMap((item) => {
    if (!isRecord(item) || item.mode === "write") return [];
    return [{ id: item.id, text: textOf(item.content), images: imagesOf(item.content) }];
  });
};

const stoppedView = (socket: Socket, conversationId: number) => {
  markTurnStopped(socket, conversationId);
  return view(socket, conversationId);
};

const queues = new WeakMap<Socket, ReturnType<typeof returnedFrom>>();

export function showReturn(socket: Socket, conversationId: number, recovered?: number) {
  const queue = queues.get(socket);
  if (recovered && queue?.[0]?.id === recovered) queue.shift();
  send(socket, { type: "conversation.unsent", conversationId, message: queue?.[0] });
}

export const stop: Feature = {
  select() {
    clearStoppedTurns();
  },
  commands: {
    "conversation.stop"(socket, command, result) {
      const current = view(socket, command.conversationId) as {
        docs: Record<string, unknown>;
      };
      const returned = returnedFrom(current.docs);
      send(socket, { ...result, ok: true, returned: [] });
      queues.set(socket, returned);
      showReturn(socket, command.conversationId);
      send(socket, {
        type: "conversation.view",
        conversationId: command.conversationId,
        view: stoppedView(socket, command.conversationId),
      });
    },
  },
};
