import { KeyedSerialQueue } from "./serial.ts";
import { reportError } from "./worker-log.ts";
import {
  placeholderName,
  type WorkspaceId,
  type WorkspaceOwner,
  type WorkspaceSummary,
} from "./workspaces.ts";

/** What became of a request to delete a workspace (`SessionIndex.deleteWorkspace`). */
export type WorkspaceDeletion =
  /** Nothing of it is left. */
  | "deleted"
  /** It is gone from every route; the directory finishes releasing what it held in the background. */
  | "pending"
  /** The person holds no workspace by this id. */
  | "absent";

/** A workspace as the directory keeps it. */
type WorkspaceRow = {
  readonly id: WorkspaceId;
  readonly name: string;
  readonly title: string | null;
  readonly created_at: number;
  readonly pending: number;
  readonly ordinal: number;
};

const workspaceSummary = (row: WorkspaceRow): WorkspaceSummary => {
  const title = row.name !== "" ? row.name : (row.title ?? "");
  return {
    id: row.id,
    title: title !== "" ? title : placeholderName(row.ordinal),
    createdAt: row.created_at,
    ...(row.pending > 0 ? { pending: row.pending } : {}),
  };
};

type WorkspaceDirectoryHost = {
  readonly storage: DurableObjectStorage;
  readonly erase: (workspace: WorkspaceId) => Promise<void>;
  readonly arm: () => Promise<void>;
};

/** Owns the directory schema, membership queries, and the journal for workspace deletion. */
export class WorkspaceDirectory {
  readonly #host: WorkspaceDirectoryHost;

  constructor(host: WorkspaceDirectoryHost) {
    this.#host = host;
  }

  /** The hosting object has erased its storage and can serve new requests again. */
  resetSchema(): void {
    this.#workspacesReady = false;
  }

  /** An older Worker could mark a deletion and stop before writing its alarm. */
  async restoreDeletions(): Promise<void> {
    const pending = this.#tables()
      .exec("SELECT 1 FROM workspaces WHERE deleting_at IS NOT NULL LIMIT 1")
      .toArray();
    if (pending.length > 0) await this.#host.arm();
  }

  /** Tries every marked deletion. False leaves unfinished work for the host's next alarm. */
  async retryDeletions(): Promise<boolean> {
    let done = true;
    const marked = this.#tables()
      .exec<{ id: WorkspaceId }>("SELECT id FROM workspaces WHERE deleting_at IS NOT NULL")
      .toArray();
    for (const { id } of marked) if (!(await this.#finishDeletion(id))) done = false;
    return done;
  }

  #workspacesReady = false;

  /**
   * Only the workspace directory uses this table: the workspaces people created, and whose each one is. A row with
   * `deleting_at` is a workspace its person deleted whose erasure has not finished: no route reaches it, no list shows
   * it, and its session opens only to be erased.
   */
  #tables() {
    const sql = this.#host.storage.sql;
    if (this.#workspacesReady) return sql;
    this.#host.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        title TEXT,
        created_at INTEGER NOT NULL,
        deleting_at INTEGER
      )`);
      sql.exec("CREATE INDEX IF NOT EXISTS workspaces_by_owner ON workspaces (owner, created_at)");
      // The ids of deleted workspaces, and nothing else of them: an id is never given again, so a create request replayed
      // after a deletion does not reopen a session that still holds itself deleted.
      sql.exec("CREATE TABLE IF NOT EXISTS deleted_workspaces (id TEXT PRIMARY KEY)");
      // `deleting_at` came after the table did.
      const columns = sql
        .exec<{ name: string }>("PRAGMA table_info(workspaces)")
        .toArray()
        .map(({ name }) => name);
      if (!columns.includes("deleting_at"))
        sql.exec("ALTER TABLE workspaces ADD COLUMN deleting_at INTEGER");
      // `pending` came later still: what waits for the person in it, as its session last counted.
      if (!columns.includes("pending"))
        sql.exec("ALTER TABLE workspaces ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
      if (!columns.includes("ordinal"))
        sql.exec("ALTER TABLE workspaces ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0");
      // Zero marks a legacy row that was never numbered. Keep names already assigned by an older Worker and
      // number the missing rows in creation order after the person's highest saved ordinal.
      sql.exec(`WITH numbered AS MATERIALIZED (
        SELECT missing.id,
          ROW_NUMBER() OVER (
            PARTITION BY missing.owner ORDER BY missing.created_at, missing.id
          ) + (
            SELECT COALESCE(MAX(known.ordinal), 0) FROM workspaces AS known
            WHERE known.owner = missing.owner
          ) AS ordinal
        FROM workspaces AS missing
        WHERE missing.ordinal = 0
      )
      UPDATE workspaces SET ordinal = numbered.ordinal
      FROM numbered WHERE workspaces.id = numbered.id`);
      sql.exec(
        "CREATE INDEX IF NOT EXISTS workspaces_erasing ON workspaces (id) WHERE deleting_at IS NOT NULL",
      );
    });
    this.#workspacesReady = true;
    return sql;
  }

  /**
   * Records a workspace for its person. Creating one with an id that already exists is the same request repeated, and
   * answers the workspace it made; an id another person holds, or one being or once deleted, answers nothing.
   */
  createWorkspace(
    owner: WorkspaceOwner,
    id: WorkspaceId,
    name: string,
    at: number,
  ): WorkspaceSummary | undefined {
    const sql = this.#tables();
    if (sql.exec("SELECT 1 FROM deleted_workspaces WHERE id = ?", id).toArray().length > 0)
      return undefined;
    sql.exec(
      `INSERT INTO workspaces (id, owner, name, created_at, ordinal)
        VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM workspaces WHERE owner = ?))
        ON CONFLICT (id) DO NOTHING`,
      id,
      owner,
      name,
      at,
      owner,
    );
    return this.ownedWorkspace(owner, id);
  }

  ownedWorkspace(owner: WorkspaceOwner, id: WorkspaceId): WorkspaceSummary | undefined {
    const row = this.#tables()
      .exec<WorkspaceRow>(
        "SELECT id, name, title, created_at, pending, ordinal FROM workspaces WHERE owner = ? AND id = ? AND deleting_at IS NULL",
        owner,
        id,
      )
      .toArray()[0];
    return row === undefined ? undefined : workspaceSummary(row);
  }

  listWorkspaces(owner: WorkspaceOwner): WorkspaceSummary[] {
    return this.#tables()
      .exec<WorkspaceRow>(
        "SELECT id, name, title, created_at, pending, ordinal FROM workspaces WHERE owner = ? AND deleting_at IS NULL ORDER BY created_at DESC, id",
        owner,
      )
      .toArray()
      .map(workspaceSummary);
  }

  /** Whether a workspace with this id was created and not deleted, whoever holds it: what a public call may ask. */
  hasWorkspace(id: WorkspaceId): boolean {
    return (
      this.#tables()
        .exec("SELECT 1 FROM workspaces WHERE id = ? AND deleting_at IS NULL", id)
        .toArray().length === 1
    );
  }

  /**
   * What the directory holds of a workspace, for its session as it opens: `live`, `deleting` while its erasure runs,
   * or `absent` for an id nobody created or one whose deletion finished, whose session opens nothing.
   */
  workspaceState(id: WorkspaceId): "live" | "deleting" | "absent" {
    const row = this.#tables()
      .exec<{ deleting_at: number | null }>("SELECT deleting_at FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    return row === undefined ? "absent" : row.deleting_at === null ? "live" : "deleting";
  }

  /** The title a workspace's main bot gave it; a name its person gave wins over it in the list. */
  workspaceTitle(id: WorkspaceId): string | undefined {
    const row = this.#tables()
      .exec<{ title: string | null }>("SELECT title FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    return row?.title ?? undefined;
  }

  setWorkspaceTitle(id: WorkspaceId, title: string): void {
    this.#tables().exec("UPDATE workspaces SET title = ? WHERE id = ?", title, id);
  }

  /** What waits for the person in a workspace, as its session counts it, so their list shows it without opening it. */
  setWorkspacePending(id: WorkspaceId, pending: number): void {
    this.#tables().exec("UPDATE workspaces SET pending = ? WHERE id = ?", pending, id);
  }

  /** One erasure of a workspace at a time: a second request waits for the first and reads what it left. */
  readonly #deletions = new KeyedSerialQueue<WorkspaceId>();

  /**
   * Deletes a person's workspace and everything it holds (https://docs.x.ai/grok-bot/bots#delete-a-bot). The row is
   * marked first, so from that moment no route reaches the workspace and no list shows it; then its session erases
   * itself and what it holds outside (`Session.eraseWorkspace`), and the row goes last. An erasure that fails is
   * finished by this object's alarm, so the person's request is never what keeps it going. Asking again while it runs
   * waits for it and answers the same.
   */
  async deleteWorkspace(owner: WorkspaceOwner, id: WorkspaceId): Promise<WorkspaceDeletion> {
    const sql = this.#tables();
    const marked = await this.#host.storage.transaction(async () => {
      const row = sql
        .exec<{ deleting_at: number | null }>(
          "SELECT deleting_at FROM workspaces WHERE owner = ? AND id = ?",
          owner,
          id,
        )
        .toArray()[0];
      if (row === undefined) return false;
      // The alarm and marker commit together. A repeat can also recover an older marker without an alarm.
      await this.#host.arm();
      if (row.deleting_at === null)
        sql.exec("UPDATE workspaces SET deleting_at = ? WHERE id = ?", Date.now(), id);
      return true;
    });
    if (!marked) return "absent";
    return (await this.#finishDeletion(id)) ? "deleted" : "pending";
  }

  /** Erases a marked workspace and removes its row; false when the erasure failed, to be tried again. */
  #finishDeletion(id: WorkspaceId): Promise<boolean> {
    return this.#deletions.run(id, async () => {
      if (this.workspaceState(id) !== "deleting") return true;
      try {
        await this.#host.erase(id);
      } catch (error) {
        reportError("Erasing a deleted workspace failed; the directory tries again", error, {
          workspace: id,
        });
        return false;
      }
      this.#host.storage.transactionSync(() => {
        const sql = this.#tables();
        sql.exec("INSERT INTO deleted_workspaces (id) VALUES (?) ON CONFLICT DO NOTHING", id);
        sql.exec("DELETE FROM workspaces WHERE id = ? AND deleting_at IS NOT NULL", id);
      });
      return true;
    });
  }
}
