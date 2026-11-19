import { PERSON_CHAT_KIND } from "./person-chat.ts";
import { ROOT_CONVERSATION_ID, inSession } from "./protocol.ts";

/**
 * Removes conversations from a session's storage. pi-durable has no call that removes one, so this deletes its rows
 * from pi-durable's SQLite tables, named as pi-durable names them (its `TABLE_NAMES`, which it never renames) and
 * opened without a prefix, as the session opens them. Run it before a Harness opens the storage: then no task runs,
 * and a task whose rows go never resumes.
 */

/** A task that had not finished when its conversation was deleted: it stops there. */
export type StoppedTask = {
  readonly id: number;
  readonly conversationId: number;
  /** Its task definition, e.g. `app.deliver-scheduled-instruction`. */
  readonly kind: string;
  readonly status: string;
};

/** What `deleteConversations` did. */
export interface ConversationDeletion {
  /** Every conversation removed: the ones asked for and the ones they owned. */
  readonly deleted: readonly number[];
  /** The unfinished tasks deleted with them. */
  readonly stopped: readonly StoppedTask[];
  /** The ones asked for that stay, each with the reason. */
  readonly kept: readonly { readonly id: number; readonly reason: string }[];
}

/**
 * The stored conversations that are not the session's (see `inSession`): chats an older version let a person start or
 * fork, which carry neither an owner nor the document that marks a chat a person started today.
 */
export const unreachableConversations = (storage: DurableObjectStorage): number[] =>
  storage.sql
    .exec<{ id: number; record: string; chat: number }>(
      `SELECT conversations.id AS id, record, EXISTS (
         SELECT 1 FROM documents
         WHERE documents.scope_kind = 'conversation'
           AND documents.owner_id = conversations.id
           AND documents.kind = ?
           AND documents.retired_at IS NULL
       ) AS chat
       FROM conversations ORDER BY conversations.id`,
      // pi-durable stores a document's kind as the JSON string it is, quotes included.
      JSON.stringify(PERSON_CHAT_KIND),
    )
    .toArray()
    .filter(
      ({ record, chat }) =>
        chat === 0 && !inSession(JSON.parse(record) as { id: number; owner?: unknown }),
    )
    .map(({ id }) => id);

/**
 * Deletes each conversation with everything it owns, in one transaction: the conversations it and its tasks own, at
 * any depth, and their entries, submissions, tasks (finished or not), and conversation and task documents with their
 * revisions. The `record_ids` rows stay, so no id is used twice. A conversation stays when it is the main
 * conversation, or when a conversation that stays was forked from it (a fork reads its parent's entries). An id with
 * no conversation is skipped, so a second run does nothing.
 */
export const deleteConversations = (
  storage: DurableObjectStorage,
  requested: readonly number[],
  options: { readonly onlyRequested?: true } = {},
): ConversationDeletion =>
  storage.transactionSync(() => {
    const { sql } = storage;
    const kept: { id: number; reason: string }[] = [];
    // Each conversation asked for, with the conversations it owns at any depth.
    const trees = new Map<number, number[]>();
    for (const id of new Set(requested)) {
      if (id === ROOT_CONVERSATION_ID) {
        kept.push({ id, reason: "it is the main conversation" });
        continue;
      }
      if (options.onlyRequested === true) {
        const dependent = sql
          .exec<{ id: number }>(
            `SELECT id FROM conversations
          WHERE owner_conversation_id = ? OR json_extract(record, '$.parent.conversationId') = ?
          ORDER BY id LIMIT 1`,
            id,
            id,
          )
          .toArray()[0];
        if (dependent !== undefined) {
          kept.push({ id, reason: `conversation ${dependent.id} depends on it` });
          continue;
        }
        const active = sql
          .exec<{ id: number }>(
            `SELECT id FROM tasks WHERE status != 'terminal'
          AND (conversation_id = ? OR id = (SELECT json_extract(record, '$.owner.taskId') FROM conversations WHERE id = ?)) LIMIT 1`,
            id,
            id,
          )
          .toArray()[0];
        if (active !== undefined) {
          kept.push({ id, reason: "it still has active work" });
          continue;
        }
      }
      const tree = sql
        .exec<{ id: number }>(
          `WITH RECURSIVE tree(id) AS (
             SELECT id FROM conversations WHERE id = ?
             UNION SELECT conversations.id FROM conversations JOIN tree ON conversations.owner_conversation_id = tree.id
           ) SELECT id FROM tree ORDER BY id`,
          id,
        )
        .toArray()
        .map((row) => row.id);
      if (tree.length > 0) trees.set(id, tree);
    }

    // Dropping one conversation can leave a fork of another without its parent, so look again until nothing changes.
    for (let changed = true; changed;) {
      changed = false;
      const going = JSON.stringify([...trees.values()].flat());
      for (const [id, tree] of trees) {
        const fork = sql
          .exec<{ id: number }>(
            `SELECT id FROM conversations
             WHERE json_extract(record, '$.parent.conversationId') IN (SELECT value FROM json_each(?))
               AND id NOT IN (SELECT value FROM json_each(?))
             ORDER BY id LIMIT 1`,
            JSON.stringify(tree),
            going,
          )
          .toArray()[0];
        if (fork === undefined) continue;
        kept.push({ id, reason: `conversation ${fork.id}, which stays, was forked from it` });
        trees.delete(id);
        changed = true;
      }
    }

    const deleted = [...new Set([...trees.values()].flat())].sort((a, b) => a - b);
    if (deleted.length === 0) return { deleted, stopped: [], kept };
    const going = JSON.stringify(deleted);
    const conversations = "SELECT value FROM json_each(?)";
    const stopped = sql
      .exec<StoppedTask>(
        `SELECT id, conversation_id AS conversationId, json_extract(record, '$.kind') AS kind, status FROM tasks
         WHERE status != 'terminal' AND conversation_id IN (${conversations}) ORDER BY id`,
        going,
      )
      .toArray();
    const documents = `SELECT id FROM documents
      WHERE (scope_kind = 'conversation' AND owner_id IN (${conversations}))
         OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id IN (${conversations})))`;
    sql.exec(`DELETE FROM document_revisions WHERE document_id IN (${documents})`, going, going);
    sql.exec(`DELETE FROM documents WHERE id IN (${documents})`, going, going);
    for (const table of ["entries", "submissions", "tasks"]) {
      sql.exec(`DELETE FROM ${table} WHERE conversation_id IN (${conversations})`, going);
    }
    sql.exec(`DELETE FROM conversations WHERE id IN (${conversations})`, going);
    return { deleted, stopped, kept };
  });
