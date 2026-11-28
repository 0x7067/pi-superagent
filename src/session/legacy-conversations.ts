import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, Storage } from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { PersonChat } from "../person-chat.ts";
import { inSession } from "../protocol.ts";
import { CONVERSATION_PAGE_SIZE } from "./host.ts";

/** Chats from older builds have neither ownership nor the durable marker for a person's chat. */
async function unmarkedConversations(
  storage: Pick<Storage, "scanConversations" | "scanDocuments">,
): Promise<ConversationId[]> {
  const result: ConversationId[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanConversations(
      {},
      CONVERSATION_PAGE_SIZE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    for (const record of page.items) {
      if (inSession(record)) continue;
      const markers = await storage.scanDocuments(
        {
          scope: { kind: "conversation", conversationId: record.id },
          kind: PersonChat.definition.kind,
          at: "current",
        },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      if (markers.items.length === 0) result.push(record.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return result;
}

/** Sweep chats from before the workspace recorded which ownerless conversations belong to a person. */
export async function removeLegacyConversationsBeforeOpen(
  storage: Pick<
    SqliteStorage,
    "scanConversations" | "scanDocuments" | "removeConversationsBeforeOpen"
  >,
): Promise<void> {
  const removed = await storage.removeConversationsBeforeOpen(
    await unmarkedConversations(storage),
    "owned-tree",
  );
  if (removed.deleted.length > 0 || removed.kept.length > 0) {
    console.log(
      JSON.stringify({ message: "Removed conversations the session does not hold", ...removed }),
    );
  }
}
