// Stop from the open chat: end the turn at once, stop the subagents that chat started, and hand the person's
// waiting messages back. Routines, schedules and triggers stay where they are.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { withdrawMessages } from "../returned.ts";
import { SandboxAssignment, stopRunningSubagents } from "../subagents.ts";
import { type CommandHandlers, refuse, type SessionHost } from "./host.ts";

/** The generation named by the composer must still be running at the withdrawal commit. */
export async function stopChatTurn(
  harness: SessionHost["harness"],
  conversationId: ConversationId,
  taskId: number,
) {
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
  if (!conversation) throw new Error("This conversation no longer exists.");
  let children: ConversationId[] = [];
  await conversation.abort(BACKGROUND_CONTEXT, {
    beforeAbort: async (tx) => {
      if ((await tx.doc(LiveDoc, conversationId)).run?.taskId !== taskId)
        throw new Error("That turn has already ended.");
      await withdrawMessages(tx, conversationId);
      children = await stopRunningSubagents(tx, conversationId);
    },
  });
  for (const child of children)
    await (await harness.conversation(child, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT);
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
    if (command.taskId === undefined) {
      refuse(host, socket, command, "reload", "Reload the app before stopping this turn.");
      return;
    }
    await stopChatTurn(host.harness, conversation.id, command.taskId);
    await host.refreshReturns(conversation.id);
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      returned: [],
    });
  },
};
