// What a person is writing, kept per person where a reload or their other device finds it (src/drafts.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clearDraft, writeDraft } from "../drafts.ts";
import { answer, type CommandHandlers } from "./host.ts";

export const draftCommands: Pick<CommandHandlers, "draft.save" | "draft.clear"> = {
  "draft.save": async (host, socket, command) => {
    // What the person is writing, kept where a reload or their other device finds it. It is the person's own
    // document, so nobody else's snapshot carries it; nothing is broadcast, because only they can see it.
    const person = host.connection(socket)?.draftPrincipal;
    if (person === undefined) throw new Error("Sign in as a person to save a private draft");
    await host.harness.commit((tx) => writeDraft(tx, person, command.draft), BACKGROUND_CONTEXT);
    answer(host, socket, command);
  },
  "draft.clear": async (host, socket, command) => {
    const person = host.connection(socket)?.draftPrincipal;
    if (person === undefined) throw new Error("Sign in as a person to clear a private draft");
    await host.harness.commit(
      (tx) => clearDraft(tx, person, command.conversationId),
      BACKGROUND_CONTEXT,
    );
    answer(host, socket, command);
  },
};
