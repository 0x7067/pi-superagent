import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type ConversationId,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Subagents } from "../subagents.ts";

const CONVERSATION_DELETIONS = "pending-conversation-deletions";
type PersonDeletion = { readonly id: ConversationId; readonly fromApp: true };
// Older requests and requests from the agent are stored as a bare conversation ID.
type PendingDeletion = ConversationId | PersonDeletion;

export async function enqueueConversationDeletion(
  storage: Pick<DurableObjectStorage, "transaction">,
  id: ConversationId,
  fromApp: boolean,
): Promise<void> {
  const entry: PendingDeletion = fromApp ? { id, fromApp: true } : id;
  await storage.transaction(async (tx) => {
    const waiting = (await tx.get<PendingDeletion[]>(CONVERSATION_DELETIONS)) ?? [];
    // The app grants owned-tree removal. An agent request also needs a result in Main.
    const queued = fromApp
      ? waiting.some((each) => typeof each !== "number" && each.id === id)
      : waiting.includes(id);
    if (!queued) await tx.put(CONVERSATION_DELETIONS, [...waiting, entry]);
  });
}

/** Remove queued chats before the Harness opens. Finish the journal after any agent reports are submitted. */
export async function removeQueuedConversations(
  storage: Pick<SqliteStorage, "removeConversationsBeforeOpen">,
  journal: Pick<DurableObjectStorage, "get" | "put" | "delete">,
): Promise<{ readonly changed: boolean; finish(harness: Harness): Promise<void> } | undefined> {
  const pending = (await journal.get<PendingDeletion[]>(CONVERSATION_DELETIONS)) ?? [];
  if (pending.length === 0) return undefined;
  const requested = pending.filter((entry) => typeof entry === "number");
  const fromApp = pending.filter((entry) => typeof entry !== "number");
  const explicit = await storage.removeConversationsBeforeOpen(requested, "exact");
  const own = await storage.removeConversationsBeforeOpen(
    fromApp.map(({ id }) => id),
    "owned-tree",
  );
  const explicitRetained = new Map(explicit.kept.map(({ id, reason }) => [id, reason]));
  // An app request can remove a tree that exact deletion had to leave in place.
  for (const id of own.deleted) explicitRetained.delete(id);
  const appRetained = new Set(own.kept.map(({ id }) => id));
  const waiting = fromApp.filter(({ id }) => appRetained.has(id));

  const gone = new Set([...requested.filter((id) => !explicitRetained.has(id)), ...own.deleted]);
  const finish = async (harness: Harness) => {
    // Agent tool requests receive a result in Main. People who deleted a chat in the app saw its row disappear.
    if (requested.length > 0) {
      await harness.commit(async (tx) => {
        const { agents } = await tx.doc(Subagents, ROOT_CONVERSATION_ID);
        for (const [id, subagent] of Object.entries(agents))
          if (gone.has(subagent.conversationId)) delete agents[id];
      }, BACKGROUND_CONTEXT);
      const main = await harness.root(BACKGROUND_CONTEXT);
      for (const id of requested) {
        const reason = explicitRetained.get(id);
        await main.submit(
          {
            type: "input",
            requestId: `conversation-deletion:${id}:${reason ?? "deleted"}`,
            content:
              reason === undefined
                ? `Conversation deletion result: chat ${id} was permanently deleted.`
                : `Conversation deletion result: chat ${id} was not deleted because ${reason}.`,
          },
          BACKGROUND_CONTEXT,
        );
      }
    }
    // A retained app conversation can still be waiting on a fork. Replay only those outstanding requests.
    if (waiting.length === pending.length) return;
    if (waiting.length === 0) await journal.delete(CONVERSATION_DELETIONS);
    else await journal.put(CONVERSATION_DELETIONS, waiting);
  };
  return { changed: gone.size > 0, finish };
}
