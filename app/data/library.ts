import type { Result, Sources } from "../app.contract.d.ts";
import {
  disconnected,
  type CommandAcknowledgements,
} from "../shared/client/command-acknowledgements.ts";
import type { PageFrames } from "../shared/client/page-frame.ts";
import {
  isLibraryAction,
  MAX_PAGE_MESSAGE_CHARACTERS,
  type LibraryItemSummary,
} from "../shared/protocol.ts";

type LibrarySession = {
  readonly acknowledgements: Pick<CommandAcknowledgements, "send">;
  readonly submitPage: (
    conversationId: number,
    item: string,
    text: string,
  ) => Promise<Result<"sendPageMessage">>;
};

/** Projects the Worker's paths onto the backend the app uses. Opening needs sign-in. A shared path needs none. */
export const libraryView = (
  items: readonly LibraryItemSummary[],
  origin: string,
  frames: Pick<PageFrames, "presentation">,
): Result<"follow">["library"] =>
  items.map((item) => ({
    id: item.id,
    kind: item.kind,
    title: item.title,
    bot: item.bot,
    conversationId: item.conversationId,
    at: item.updatedAt,
    open: `${origin}${item.open}`,
    shared: item.shared === undefined ? "" : `${origin}${item.shared}`,
    embed: item.embed === true,
    version: item.version,
    ...frames.presentation(item),
  }));

export const librarySources = (
  session: (scope: string) => LibrarySession | undefined,
): Pick<Sources, "manageLibrary" | "sendPageMessage"> => ({
  manageLibrary: ([scope, itemId, action]) => {
    const workspace = session(scope);
    if (workspace === undefined) return disconnected();
    if (!isLibraryAction(action)) return { ok: false, error: `Unknown Library action: ${action}` };
    return workspace.acknowledgements.send({ type: "library.manage", itemId, action });
  },
  // A person sends what a page proposed. The session marks the prompt as coming from that page.
  sendPageMessage: ([scope, conversationId, item, text]) => {
    const workspace = session(scope);
    if (workspace === undefined) return disconnected();
    if (text.trim() === "" || text.length > MAX_PAGE_MESSAGE_CHARACTERS)
      return { ok: false, error: "The page's message is empty or too long to send." };
    return workspace.submitPage(conversationId, item, text);
  },
});
