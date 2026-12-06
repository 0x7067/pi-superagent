// Stop from the open chat: end the turn at once, stop the subagents that chat started, and hand the person's
// waiting messages back. Routines, schedules and triggers stay where they are.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InboxDoc, type ConversationId } from "@earendil-works/pi-durable";
import { queuedInputs, type ImagePart } from "../protocol.ts";
import { SandboxAssignment, stopRunningSubagents } from "../subagents.ts";
import { type CommandHandlers, refuse, type SessionHost } from "./host.ts";

const SPEAKER = /^\[([^\]\n]{1,40})\]\n/;

export type ReturnedMessage = {
  readonly text: string;
  readonly images: readonly ImagePart[];
};

/**
 * Ends the conversation's ordinary turn and the subagents it started. A host submission (its request id carries a
 * colon: a routine, a trigger, mail, a page, a subagent report) is marked to stay queued before the abort, because
 * abort withdraws every queued input that was not marked, and those inputs are not the person's draft. The person's
 * own waiting messages are read first and withdrawn with the turn, so the caller can put them back unsent.
 */
export async function stopChatTurn(
  harness: SessionHost["harness"],
  conversationId: ConversationId,
): Promise<readonly ReturnedMessage[]> {
  const kept = await harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, conversationId);
    const personIds: number[] = [];
    for (const item of inbox.items) {
      if (item.mode === "write") continue;
      const requestId = (await tx.submission(item.id))?.requestId ?? "";
      if (requestId.includes(":")) {
        item.onAbort = "keep";
        continue;
      }
      personIds.push(item.id);
    }
    return { personIds, children: await stopRunningSubagents(tx, conversationId) };
  }, BACKGROUND_CONTEXT);

  const queued = queuedInputs(await harness.snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT));
  const returned = queued
    .filter((item) => kept.personIds.includes(item.submissionId))
    .map((item) => {
      const speaker = SPEAKER.exec(item.text);
      return {
        text: speaker === null ? item.text : item.text.slice(speaker[0].length),
        images: item.images,
      };
    });

  // Children first. A report already on its way queues on the parent or starts a turn, and the parent abort that
  // follows ends it. A completion that has not reported yet sees the stopped mark and reports nothing.
  for (const child of kept.children) {
    await (await harness.conversation(child, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
  }
  await (await harness.conversation(conversationId, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
  return returned;
}

export const stopCommands: Pick<CommandHandlers, "conversation.stop"> = {
  "conversation.stop": async (host, socket, command) => {
    const conversation = await host.requireConversation(command.conversationId as ConversationId);
    const assignment = await host.harness.snapshot(
      SandboxAssignment,
      conversation.id,
      BACKGROUND_CONTEXT,
    );
    if (assignment?.historical === true) {
      refuse(
        host,
        socket,
        command,
        "historical",
        "This conversation is historical. Write in the main chat or a chat of your own.",
      );
      return;
    }
    const returned = await stopChatTurn(host.harness, conversation.id);
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      returned: returned.map((message) => ({
        text: message.text,
        images: message.images.map((image) => ({ type: image.type, data: image.data })),
      })),
    });
  },
};
