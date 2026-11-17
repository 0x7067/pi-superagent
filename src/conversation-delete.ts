import { ROOT_CONVERSATION_ID, inSession } from "./protocol.ts";

/**
 * Removes conversations from a session's storage. pi-durable has no call that removes one, so this deletes its rows
 * from pi-durable's SQLite tables, named as pi-durable names them (its `TABLE_NAMES`, which it never renames) and
 * opened without a prefix, as the session opens them. Run it before a Harness opens the storage: a Harness keeps no
 * copy of a row, but one that is running may be about to write to a conversation's tasks.
 */

/** What `deleteConversations` did. */
export interface ConversationDeletion {
  /** Every conversation removed: the ones asked for and the ones they owned. */
  readonly deleted: readonly number[];
  /** The ones asked for that stay, each with the reason. */
  readonly kept: readonly { readonly id: number; readonly reason: string }[];
}

/** The stored conversations that are not the session's (see `inSession`): chats an older version let a person start or fork. */
export const unreachableConversations = (storage: DurableObjectStorage): number[] =>
  storage.sql
    .exec<{ id: number; record: string }>("SELECT id, record FROM conversations ORDER BY id")
    .toArray()
    .filter(({ record }) => !inSession(JSON.parse(record) as { id: number; owner?: unknown }))
    .map(({ id }) => id);

/**
 * Deletes each conversation with everything it owns, in one transaction: the conversations it and its tasks own, at
 * any depth, and their entries, submissions, tasks, and conversation and task documents with their revisions. The
 * `record_ids` rows stay, so no id is used twice. A conversation stays when it is the main conversation, when a task
 * of it or of what it owns has not finished, or when a conversation that stays was forked from it (a fork reads its
 * parent's entries). An id with no conversation is skipped, so a second run does nothing.
 */
export const deleteConversations = (
  storage: DurableObjectStorage,
  requested: readonly number[],
): ConversationDeletion =>
  storage.transactionSync(() => {
    const { sql } = storage;
    const idsOf = (cursor: SqlStorageCursor<{ id: number }>): number[] =>
      cursor.toArray().map(({ id }) => id);
    const kept: { id: number; reason: string }[] = [];
    // Each conversation asked for, with the conversations it owns at any depth.
    const trees = new Map<number, number[]>();
    for (const id of new Set(requested)) {
      if (id === ROOT_CONVERSATION_ID) {
        kept.push({ id, reason: "it is the main conversation" });
        continue;
      }
      const tree = idsOf(
        sql.exec<{ id: number }>(
          `WITH RECURSIVE tree(id) AS (
             SELECT id FROM conversations WHERE id = ?
             UNION SELECT conversations.id FROM conversations JOIN tree ON conversations.owner_conversation_id = tree.id
           ) SELECT id FROM tree ORDER BY id`,
          id,
        ),
      );
      if (tree.length === 0) continue;
      const { unfinished } = sql
        .exec<{ unfinished: number }>(
          `SELECT count(*) AS unfinished FROM tasks
           WHERE status != 'terminal' AND conversation_id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(tree),
        )
        .one();
      if (unfinished > 0) {
        kept.push({ id, reason: `${unfinished} of its tasks have not finished` });
        continue;
      }
      trees.set(id, tree);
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
    if (deleted.length > 0) {
      const going = JSON.stringify(deleted);
      const conversations = "SELECT value FROM json_each(?)";
      const documents = `SELECT id FROM documents
        WHERE (scope_kind = 'conversation' AND owner_id IN (${conversations}))
           OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id IN (${conversations})))`;
      sql.exec(`DELETE FROM document_revisions WHERE document_id IN (${documents})`, going, going);
      sql.exec(`DELETE FROM documents WHERE id IN (${documents})`, going, going);
      for (const table of ["entries", "submissions", "tasks"]) {
        sql.exec(`DELETE FROM ${table} WHERE conversation_id IN (${conversations})`, going);
      }
      sql.exec(`DELETE FROM conversations WHERE id IN (${conversations})`, going);
    }
    return { deleted, kept };
  });
