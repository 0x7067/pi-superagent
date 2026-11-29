import type { Result, Sources } from "../app.contract.d.ts";
import {
  type CommandAcknowledgements,
  disconnected,
  type SocketReceipt,
  type UnsentCommand,
} from "../shared/client/command-acknowledgements.ts";
import { isBotPicture, MAX_PROMPT_CHARACTERS, type ChatManageAction } from "../shared/protocol.ts";

type Made = Result<"forkMessage">;
type CreateCommand = Extract<UnsentCommand, { type: "conversation.create" }>;
type ConversationSession = {
  readonly acknowledgements: Pick<CommandAcknowledgements, "confirm" | "request">;
  readonly error: () => string | undefined;
};

const failed = (error: string): Made => ({ ok: false, conversationId: 0, error });

const madeOf = (receipt: SocketReceipt, sendError: () => string): Made => {
  if (!receipt.ok) {
    if ("reason" in receipt && receipt.reason === "not-sent") return failed(sendError());
    return failed(receipt.error.message);
  }
  if (receipt.command === "conversation.create" || receipt.command === "fork.submit")
    return { ok: true, conversationId: receipt.conversationId ?? 0, error: "" };
  return failed("The session returned an unexpected conversation reply.");
};

/** Conversation operations wait for the Worker to confirm the change or assign a new conversation ID. */
export const conversationSources = (
  session: (scope: string) => ConversationSession | undefined,
): Pick<
  Sources,
  | "archiveChat"
  | "createChat"
  | "createGroupChat"
  | "deleteChat"
  | "forkMessage"
  | "labelChat"
  | "pictureChat"
  | "pinChat"
  | "renameChat"
> => {
  const create = async (scope: string, command: CreateCommand): Promise<Result<"createChat">> => {
    const workspace = session(scope);
    if (workspace === undefined) return { scope, ...failed(disconnected().error) };
    const receipt = await workspace.acknowledgements.request(command);
    return { scope, ...madeOf(receipt, () => workspace.error() ?? disconnected().error) };
  };

  const manage = async (scope: string, conversationId: number, action: ChatManageAction) => {
    const reply = await (session(scope)?.acknowledgements.confirm({
      type: "conversation.manage",
      conversationId,
      action,
    }) ?? disconnected());
    return { scope, ...reply };
  };

  return {
    renameChat: ([scope, conversationId, title]) =>
      manage(scope, conversationId, { kind: "rename", title }),
    archiveChat: ([scope, conversationId, archived]) =>
      manage(scope, conversationId, { kind: "archive", archived }),
    pinChat: ([scope, conversationId, pinned]) =>
      manage(scope, conversationId, { kind: "pin", pinned }),
    labelChat: ([scope, conversationId, label]) =>
      manage(scope, conversationId, { kind: "label", label }),
    pictureChat: ([scope, conversationId, picture]) =>
      isBotPicture(picture)
        ? manage(scope, conversationId, { kind: "picture", picture })
        : { scope, ok: false, error: "That picture is not one a bot can wear" },
    deleteChat: ([scope, conversationId]) => manage(scope, conversationId, { kind: "delete" }),
    createChat: ([scope, name]) => create(scope, { type: "conversation.create", name }),
    createGroupChat: ([scope, name, members]) =>
      create(scope, { type: "conversation.create", ...(name === "" ? {} : { name }), members }),
    forkMessage: async ([scope, conversationId, entryId, direction]) => {
      const workspace = session(scope);
      if (workspace === undefined) return failed(disconnected().error);
      const wanted = direction.trim();
      if (wanted === "") return failed("Say what should be different before forking");
      if (wanted.length > MAX_PROMPT_CHARACTERS)
        return failed(
          `A direction cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`,
        );
      if (entryId < 1) return failed("That message cannot be forked");

      const receipt = await workspace.acknowledgements.request({
        type: "fork.submit",
        conversationId,
        entryId,
        direction: wanted,
      });
      return madeOf(receipt, () => workspace.error() ?? "");
    },
  };
};
