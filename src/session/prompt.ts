// What a person says to a bot: a typed message, a message an embedded page proposed, a voice note and a demonstration,
// each admitted to the bot's conversation as theirs (src/prompt-identity.ts, src/pages.ts, src/voice.ts, src/teach.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { dismissApprovals } from "../approvals.ts";
import { computerId } from "../workspaces.ts";
import { readGroup, sayInGroup } from "../group.ts";
import { admitPageMessage, embeddedPage, Library } from "../pages.ts";
import { admitPrompt } from "../prompt-identity.ts";
import { promptContent } from "../protocol.ts";
import { SandboxAssignment } from "../subagents.ts";
import { admitDemonstration, type DemonstrationInput, type DemonstrationResult } from "../teach.ts";
import {
  type voiceNoteAdmission,
  type RecordedNote,
  type VoiceNoteResult,
  type Transcriber,
} from "../voice.ts";
import { type CommandHandlers, refuse, type SessionHost } from "./host.ts";

const attributedPrompt = (username: string, content: string): string => `[${username}]\n${content}`;

/**
 * The person sent what an embedded page proposed: it goes to the bot that made the page, marked as from the page, and
 * counts as nothing the person said, so it closes none of the bot's open cards (src/pages.ts, `admitPageMessage`). A
 * page that is gone or no longer embedded, or whose bot is gone or historical, takes no message.
 */
async function submitPageMessage(
  host: SessionHost,
  socket: WebSocket,
  command: { readonly requestId: string; readonly content: string; readonly page: string },
): Promise<void> {
  const item = embeddedPage(await host.harness.snapshot(Library, BACKGROUND_CONTEXT), command.page);
  const conversation =
    item === undefined
      ? undefined
      : await host.sessionConversation(item.conversationId as ConversationId);
  const historical =
    conversation !== undefined &&
    (await host.harness.snapshot(SandboxAssignment, conversation.id, BACKGROUND_CONTEXT))
      ?.historical === true;
  if (item === undefined || conversation === undefined || historical) {
    host.send(socket, {
      type: "command.result",
      command: "prompt.submit",
      requestId: command.requestId,
      ok: false,
      error: { code: "refused", message: "This page can no longer send its bot a message." },
    });
    return;
  }
  // Armed before the work is admitted, as a person's own message is.
  await host.arm({ ...host.harness.wake(), active: true });
  const submissionId = await admitPageMessage(
    host.harness,
    conversation,
    item,
    {
      author: host.connection(socket)?.username ?? "Guest",
      text: command.content,
      requestId: command.requestId,
    },
    BACKGROUND_CONTEXT,
  );
  host.send(socket, {
    type: "command.result",
    command: "prompt.submit",
    requestId: command.requestId,
    ok: true,
    conversationId: conversation.id,
    submissionId,
  });
}

export const promptCommands: Pick<CommandHandlers, "prompt.submit"> = {
  "prompt.submit": async (host, socket, command) => {
    host.setTyping(socket, false);
    if (command.page !== undefined) {
      await submitPageMessage(host, socket, { ...command, page: command.page });
      return;
    }
    // Refused before the session list hears of it: a prompt to a chat the session does not hold names nothing.
    const conversation = await host.requireConversation(command.conversationId as ConversationId);
    const connection = host.connection(socket);
    // A closed conversation is history: a subagent's that stopped, or one a retired work item ran in. Its transcript
    // stays readable, and a message there is refused rather than waking what it ran.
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
    // A group chat runs no agent of its own: the message is recorded there as the person's and handed to each bot of
    // the group, which answers in the group in its own name.
    const group = await readGroup(host.harness, conversation.id, BACKGROUND_CONTEXT);
    if (group !== undefined) {
      // A bot reads a group's messages as words: an image would reach none of them, so it is refused, not dropped.
      if ((command.images?.length ?? 0) > 0) {
        refuse(
          host,
          socket,
          command,
          "refused",
          "A group chat takes words only: send the image to one bot in its own chat.",
        );
        return;
      }
      await host.listPrompt(conversation.id, command.content);
      await host.arm({ ...host.harness.wake(), active: true });
      await sayInGroup(
        host.harness,
        group,
        {
          author: connection?.username ?? "Guest",
          text: command.content,
          requestId: command.requestId,
        },
        BACKGROUND_CONTEXT,
      );
      host.send(socket, {
        type: "command.result",
        command: command.type,
        requestId: command.requestId,
        ok: true,
        conversationId: conversation.id,
      });
      return;
    }
    await host.listPrompt(conversation.id, command.content);
    // Arm before admitting work: `onWake` runs after the commit, so an instance that dies in between is still woken.
    // An early alarm is harmless; a missing one strands the turn.
    await host.arm({ ...host.harness.wake(), active: true });
    // A new message instead of an answer closes the conversation's open cards, as Grok Bot's do: the run that waits on
    // them goes on, and reads this message next instead of waiting behind a question nobody is answering. A replay of
    // a message the session already took (a reconnect resending it) is no new message: the cards its own run raised
    // stay open.
    const replayed = await host.harness.commit(
      async (tx) =>
        (await tx.submissionByRequest(conversation.id, command.requestId)) !== undefined,
      BACKGROUND_CONTEXT,
    );
    if (!replayed)
      await dismissApprovals(
        host.harness,
        conversation.id,
        connection?.username ?? "Guest",
        BACKGROUND_CONTEXT,
      );
    const submissionId = await admitPrompt(
      host.harness,
      conversation,
      {
        content: promptContent(
          attributedPrompt(connection?.username ?? "Guest", command.content),
          command.images,
        ),
        requestId: command.requestId,
      },
      connection?.identity,
      BACKGROUND_CONTEXT,
    );
    host.send(socket, {
      type: "command.result",
      command: command.type,
      requestId: command.requestId,
      ok: true,
      conversationId: conversation.id,
      submissionId,
    });
  },
};

/**
 * A voice note a person recorded in the app (`POST /api/voice-notes`): transcribed, kept on the workspace's computer,
 * and admitted as the person's message in a bot's conversation.
 */
export async function voiceNote(
  host: SessionHost,
  input: {
    readonly conversationId: number;
    readonly note: RecordedNote;
    readonly admit: ReturnType<typeof voiceNoteAdmission>;
    readonly transcribe?: Transcriber;
  },
): Promise<VoiceNoteResult> {
  const { conversationId, note, admit, transcribe } = input;
  host.refuseErased();
  const conversation = await host.sessionConversation(conversationId as ConversationId);
  if (conversation === undefined) return { ok: false, error: "No such conversation" };
  await host.arm({ ...host.harness.wake(), active: true });
  const result = await admit(
    {
      harness: host.harness,
      conversation,
      computer: host.sandboxes(computerId(host.objectId)),
      transcribe,
    },
    note,
    BACKGROUND_CONTEXT,
  );
  // A new note (a replay brings no text): a chat it starts is named after its words, as a typed first message names
  // it, and it closes the conversation's open approval cards as a typed message does.
  if (result.ok && result.text !== undefined) {
    await host.listPrompt(conversation.id, result.text);
    await dismissApprovals(host.harness, conversation.id, note.author, BACKGROUND_CONTEXT);
  }
  return result;
}

/**
 * A demonstration a person recorded in the workspace's browser (src/teach.ts): admitted as their message in a bot's
 * conversation, the main one when they name none, with its files on the workspace's computer.
 */
export async function demonstrated(
  host: SessionHost,
  conversationId: number | undefined,
  input: DemonstrationInput,
): Promise<DemonstrationResult> {
  host.refuseErased();
  const conversation = await host.sessionConversation(
    (conversationId ?? ROOT_CONVERSATION_ID) as ConversationId,
  );
  if (conversation === undefined) return { ok: false, error: "No such conversation" };
  await host.arm({ ...host.harness.wake(), active: true });
  const result = await admitDemonstration(
    {
      harness: host.harness,
      conversation,
      computer: host.sandboxes(computerId(host.objectId)),
    },
    input,
    BACKGROUND_CONTEXT,
  );
  if (result.ok) {
    // A new demonstration (a replay brings no text): a chat it starts is named after the person's message, as a typed
    // first message names it.
    if (result.text !== undefined) await host.listPrompt(conversation.id, result.text);
    await dismissApprovals(host.harness, conversation.id, input.author, BACKGROUND_CONTEXT);
  }
  return result;
}
