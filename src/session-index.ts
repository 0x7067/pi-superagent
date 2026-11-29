import { DurableObject } from "cloudflare:workers";
import { KeyedSerialQueue } from "./serial.ts";
import {
  DeviceDirectory,
  type DeviceListing,
  type DeviceViewer,
  type PresentedDevice,
  type Revocation,
} from "./devices.ts";
import { newTemplateCode, parseTemplate, type TemplateStore } from "./templates.ts";
import {
  placeholderName,
  RETIRED_INSTANCE_PREFIX,
  type WorkspaceId,
  type WorkspaceOwner,
  type WorkspaceSummary,
  workspaceSessionName,
} from "./workspaces.ts";
import { logEvent, reportError } from "./worker-log.ts";

/** One session as the landing page lists it. */
export type SessionListing = {
  /** The id in the session's URL. */
  readonly id: string;
  /** What the session is about, as the agent named it; absent until it has one. */
  readonly title?: string;
  readonly createdAt: number;
  readonly activeAt: number;
};

const MAX_LISTED = 200;
const WORKSPACE_DIRECTORY_NAME = "workspace-directory";

/** How long the directory waits before it tries again to finish a workspace's deletion that a request could not. */
const DELETION_RETRY_MS = 5 * 60_000;

/** Marks a specific legacy instance for the directory's erasure alarm. */
const RETIRE_INSTANCE = "retire-instance:";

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

/**
 * A word of a title that is shaped like a repository: `owner/name` in GitHub's characters — the owner's letters,
 * digits and hyphens, the name's letters, digits, hyphens, underscores and dots — as `GITHUB_REPO` carries it.
 */
const NAMED_REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/u;

/** A file name, which a repository name is not: `session-title.ts`, `package.json`. */
const FILE_NAME = /\.[A-Za-z0-9]+$/u;

/**
 * Whether a title names a GitHub repository other than `repo`, the repository the deployment serves: a title's words
 * are what people read, and a word shaped like `owner/name` names a repository unless it is the served one. Only a
 * word of that shape does: punctuation is dropped from a word's ends, so `(owner/name),` names one too, while a URL
 * path (`/api/sessions`), a file (`src/session-title.ts`) and a title with no repository in it name none. Case does
 * not tell two names apart, as GitHub ignores it.
 */
export function namesAnotherRepository(title: string, repo: string): boolean {
  if (repo === "") return false;
  const served = repo.toLowerCase();
  return title.split(/\s+/u).some((word) => {
    const name = NAMED_REPOSITORY.exec(word.replace(/^[^\w/-]+|[^\w-]+$/gu, ""));
    if (name === null || FILE_NAME.test(name[2] ?? "")) return false;
    return `${name[1]}/${name[2]}`.toLowerCase() !== served;
  });
}

/** A row of the index, as it is kept. */
type StoredSession = {
  readonly title: string | null;
  /** Whether the agent named the title, rather than a row carrying the repository's name from before it named any. */
  readonly named: number;
};

/** The title a session shows from the one the index keeps; `undefined` while it shows none. */
const shownTitle = (row: StoredSession, repo: string): string | undefined => {
  if (row.title === null) return undefined;
  // A title the agent gave the session is kept as it is, whatever it says: naming the session again would replace it
  // on every request, and the model was told which repository the session serves.
  if (row.named !== 0) return row.title;
  // The repository's own name is no title of its own: a row made before the agent named sessions carries it.
  if (row.title === repo) return undefined;
  // A title naming a repository this deployment does not serve says nothing about the session's work.
  return namesAnotherRepository(row.title, repo) ? undefined : row.title;
};

/**
 * The list of sessions. A session is a Durable Object found by name, and Cloudflare cannot enumerate names, so this
 * one object remembers each session that was created, opened or prompted.
 */
export class SessionIndex extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sessionsTable();
    if (ctx.id.name === WORKSPACE_DIRECTORY_NAME) {
      void ctx.blockConcurrencyWhile(async () => {
        // An older Worker could mark a deletion and stop before writing its alarm.
        const pending = this.#workspaceDirectory()
          .exec("SELECT 1 FROM workspaces WHERE deleting_at IS NOT NULL LIMIT 1")
          .toArray();
        if (pending.length > 0) await this.#armErasure();
      });
    }
  }

  #sessionsTable(): void {
    const ctx = this.ctx;
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        named INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        active_at INTEGER NOT NULL
      )`,
    );
    // `named` came after the table did: rows an earlier version kept have no such column, and their title is not one
    // the agent named, so a title naming another repository still replaces it once.
    const columns = ctx.storage.sql
      .exec<{ name: string }>(`PRAGMA table_info(sessions)`)
      .toArray()
      .map(({ name }) => name);
    if (!columns.includes("named")) {
      ctx.storage.sql.exec(`ALTER TABLE sessions ADD COLUMN named INTEGER NOT NULL DEFAULT 0`);
    }
  }

  #workspacesReady = false;

  /**
   * Only the workspace directory uses this table: the workspaces people created, and whose each one is. A row with
   * `deleting_at` is a workspace its person deleted whose erasure has not finished: no route reaches it, no list shows
   * it, and its session opens only to be erased.
   */
  #workspaceDirectory() {
    const sql = this.ctx.storage.sql;
    if (this.#workspacesReady) return sql;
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
    // `ordinal` came after that: which of its person's workspaces each one is, in the order they were made, given once
    // so its placeholder name never shifts. Those made before it are numbered by when they were made.
    if (!columns.includes("ordinal")) {
      sql.exec("ALTER TABLE workspaces ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0");
      sql.exec(`UPDATE workspaces SET ordinal = (
        SELECT COUNT(*) FROM workspaces AS earlier
        WHERE earlier.owner = workspaces.owner
          AND (earlier.created_at < workspaces.created_at
            OR (earlier.created_at = workspaces.created_at AND earlier.id <= workspaces.id))
      )`);
    }
    sql.exec(
      "CREATE INDEX IF NOT EXISTS workspaces_erasing ON workspaces (id) WHERE deleting_at IS NOT NULL",
    );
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
    const sql = this.#workspaceDirectory();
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
    const row = this.#workspaceDirectory()
      .exec<WorkspaceRow>(
        "SELECT id, name, title, created_at, pending, ordinal FROM workspaces WHERE owner = ? AND id = ? AND deleting_at IS NULL",
        owner,
        id,
      )
      .toArray()[0];
    return row === undefined ? undefined : workspaceSummary(row);
  }

  listWorkspaces(owner: WorkspaceOwner): WorkspaceSummary[] {
    return this.#workspaceDirectory()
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
      this.#workspaceDirectory()
        .exec("SELECT 1 FROM workspaces WHERE id = ? AND deleting_at IS NULL", id)
        .toArray().length === 1
    );
  }

  /**
   * What the directory holds of a workspace, for its session as it opens: `live`, `deleting` while its erasure runs,
   * or `absent` for an id nobody created or one whose deletion finished, whose session opens nothing.
   */
  workspaceState(id: WorkspaceId): "live" | "deleting" | "absent" {
    const row = this.#workspaceDirectory()
      .exec<{ deleting_at: number | null }>("SELECT deleting_at FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    return row === undefined ? "absent" : row.deleting_at === null ? "live" : "deleting";
  }

  /** The title a workspace's main bot gave it; a name its person gave wins over it in the list. */
  workspaceTitle(id: WorkspaceId): string | undefined {
    const row = this.#workspaceDirectory()
      .exec<{ title: string | null }>("SELECT title FROM workspaces WHERE id = ?", id)
      .toArray()[0];
    return row?.title ?? undefined;
  }

  setWorkspaceTitle(id: WorkspaceId, title: string): void {
    this.#workspaceDirectory().exec("UPDATE workspaces SET title = ? WHERE id = ?", title, id);
  }

  /** What waits for the person in a workspace, as its session counts it, so their list shows it without opening it. */
  setWorkspacePending(id: WorkspaceId, pending: number): void {
    this.#workspaceDirectory().exec("UPDATE workspaces SET pending = ? WHERE id = ?", pending, id);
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
    const sql = this.#workspaceDirectory();
    const marked = await this.ctx.storage.transaction(async () => {
      const row = sql
        .exec<{ deleting_at: number | null }>(
          "SELECT deleting_at FROM workspaces WHERE owner = ? AND id = ?",
          owner,
          id,
        )
        .toArray()[0];
      if (row === undefined) return false;
      // The alarm and marker commit together. A repeat can also recover an older marker without an alarm.
      await this.#armErasure();
      if (row.deleting_at === null)
        sql.exec("UPDATE workspaces SET deleting_at = ? WHERE id = ?", Date.now(), id);
      return true;
    });
    if (!marked) return "absent";
    return (await this.#finishDeletion(id)) ? "deleted" : "pending";
  }

  /** Schedule the next attempt, preserving an earlier wake for other erasures. */
  async #armErasure(delay = DELETION_RETRY_MS): Promise<void> {
    const at = Date.now() + delay;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > at) await this.ctx.storage.setAlarm(at);
  }

  /** Erases a marked workspace and removes its row; false when the erasure failed, to be tried again. */
  #finishDeletion(id: WorkspaceId): Promise<boolean> {
    return this.#deletions.run(id, async () => {
      if (this.workspaceState(id) !== "deleting") return true;
      try {
        await this.env.SESSIONS.getByName(workspaceSessionName(id)).eraseWorkspace();
      } catch (error) {
        reportError("Erasing a deleted workspace failed; the directory tries again", error, {
          workspace: id,
        });
        return false;
      }
      this.ctx.storage.transactionSync(() => {
        const sql = this.#workspaceDirectory();
        sql.exec("INSERT INTO deleted_workspaces (id) VALUES (?) ON CONFLICT DO NOTHING", id);
        sql.exec("DELETE FROM workspaces WHERE id = ? AND deleting_at IS NOT NULL", id);
      });
      return true;
    });
  }

  /** Whether this object holds a table by this name: each directory keeps only its own. */
  #holds(table: string): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)
        .toArray().length === 1
    );
  }

  /**
   * Finishes what a request could not: the workspace deletions, and the erasure of the retired shared instances
   * (`retireInstances`). Comes back while anything is left.
   */
  override async alarm(): Promise<void> {
    let left = false;
    if (this.#holds("instances") && !(await this.#eraseInstances())) left = true;
    if (this.#holds("workspaces")) {
      const marked = this.#workspaceDirectory()
        .exec<{ id: WorkspaceId }>("SELECT id FROM workspaces WHERE deleting_at IS NOT NULL")
        .toArray();
      for (const { id } of marked) if (!(await this.#finishDeletion(id))) left = true;
    }
    if (left) await this.#armErasure();
  }

  /** Queue erasure only for the legacy instances an operator explicitly selected. */
  async retireInstances(ids: readonly string[]): Promise<number> {
    return this.ctx.storage.transaction(async () => {
      const available = new Set(this.instanceIds());
      const queued = [...new Set(ids)].filter((id) => available.has(id));
      if (queued.length === 0) return 0;
      await this.#armErasure(1000);
      await this.ctx.storage.put(
        Object.fromEntries(queued.map((id) => [`${RETIRE_INSTANCE}${id}`, true])),
      );
      return queued.length;
    });
  }

  /** The ids of the retired shared instances still to be erased: what an operator's read across all sessions walks. */
  instanceIds(): string[] {
    if (!this.#holds("instances")) return [];
    return this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM instances ORDER BY created_at, id")
      .toArray()
      .map(({ id }) => id);
  }

  /** Whether the shared instance `id` is still to be erased: its session opens only for that. */
  instanceRetiring(id: string): boolean {
    return (
      this.#holds("instances") &&
      this.ctx.storage.sql.exec("SELECT 1 FROM instances WHERE id = ?", id).toArray().length === 1
    );
  }

  /** Erases each approved instance; false leaves an unsuccessful erasure queued for retry. */
  async #eraseInstances(): Promise<boolean> {
    const queued = await this.ctx.storage.list({ prefix: RETIRE_INSTANCE });
    let done = true;
    for (const key of queued.keys()) {
      const id = key.slice(RETIRE_INSTANCE.length);
      try {
        if (this.instanceRetiring(id)) {
          await this.env.SESSIONS.getByName(`${RETIRED_INSTANCE_PREFIX}${id}`).eraseWorkspace();
          if (this.#holds("instance_repositories"))
            this.ctx.storage.sql.exec("DELETE FROM instance_repositories WHERE id = ?", id);
          this.ctx.storage.sql.exec("DELETE FROM instances WHERE id = ?", id);
          logEvent("Erased a retired shared instance", { instance: id });
        }
        await this.ctx.storage.delete(key);
      } catch (error) {
        done = false;
        reportError("Erasing a retired shared instance failed; the directory tries again", error, {
          instance: id,
        });
      }
    }
    return done;
  }

  /**
   * Email addresses, in the directory object: each workspace's one local part, for good (src/email.ts). A random part
   * after the readable one keeps the address from being guessed from the workspace's name.
   */
  #emailDirectory() {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS email_addresses (
      local TEXT PRIMARY KEY,
      session TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )`);
    return sql;
  }

  /** The local part of a workspace's address: the one it was given, or a new one made from `readable`. */
  emailAddress(session: string, readable: string, at: number): string {
    const sql = this.#emailDirectory();
    for (;;) {
      const kept = sql
        .exec<{ local: string }>("SELECT local FROM email_addresses WHERE session = ?", session)
        .toArray()[0];
      if (kept !== undefined) return kept.local;
      const letters = "abcdefghijkmnpqrstuvwxyz23456789";
      const random = [...crypto.getRandomValues(new Uint8Array(8))]
        .map((byte) => letters[byte % letters.length])
        .join("");
      // A local part taken by another workspace is drawn again; the session's own row, once written, is the answer.
      sql.exec(
        "INSERT INTO email_addresses (local, session, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
        `${readable}-${random}`,
        session,
        at,
      );
    }
  }

  /** Forgets a deleted workspace's address: mail to it is refused from now on, as to one that never existed. */
  forgetEmailAddress(session: string): void {
    this.#emailDirectory().exec("DELETE FROM email_addresses WHERE session = ?", session);
  }

  /** The workspace an address's local part (without its `+tag`) belongs to. */
  emailWorkspace(local: string): string | undefined {
    return this.#emailDirectory()
      .exec<{ session: string }>("SELECT session FROM email_addresses WHERE local = ?", local)
      .toArray()[0]?.session;
  }

  #templatesReady = false;

  /**
   * Bot templates (src/templates.ts), kept by the one object `templateStore` names: a template outlives the bot that
   * shared it, and any workspace of the deployment reads it by its code. `source` is the session that published it,
   * so deleting that workspace deletes its templates; a row from before it was kept has none.
   */
  #templates() {
    const sql = this.ctx.storage.sql;
    if (this.#templatesReady) return sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS templates (
      code TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT
    )`);
    const columns = sql
      .exec<{ name: string }>("PRAGMA table_info(templates)")
      .toArray()
      .map(({ name }) => name);
    if (!columns.includes("source")) sql.exec("ALTER TABLE templates ADD COLUMN source TEXT");
    sql.exec("CREATE INDEX IF NOT EXISTS templates_by_source ON templates (source)");
    this.#templatesReady = true;
    return sql;
  }

  putTemplate(code: string, body: string, at: number, source?: string): void {
    this.#templates().exec(
      "INSERT INTO templates (code, body, updated_at, source) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at, source = COALESCE(templates.source, excluded.source)",
      code,
      body,
      at,
      source ?? null,
    );
  }

  template(code: string): string | undefined {
    return this.#templates()
      .exec<{ body: string }>("SELECT body FROM templates WHERE code = ?", code)
      .toArray()[0]?.body;
  }

  deleteTemplate(code: string): void {
    this.#templates().exec("DELETE FROM templates WHERE code = ?", code);
  }

  /** Deletes every template a session published: its links stop working. */
  deleteTemplatesFrom(source: string): void {
    this.#templates().exec("DELETE FROM templates WHERE source = ?", source);
  }

  #devices: DeviceDirectory | undefined;

  /** Only the device directory object (`deviceDirectory`) uses these tables: src/devices.ts. */
  #deviceTables(): DeviceDirectory {
    this.#devices ??= new DeviceDirectory(this.ctx.storage.sql);
    return this.#devices;
  }

  recordDevice(
    person: string,
    id: string,
    label: string,
    issuedAt: number,
    expiresAt: number,
    key: string,
  ) {
    this.#deviceTables().record(person, id, label, issuedAt, expiresAt, key);
  }

  admitDevice(device: PresentedDevice, now: number): boolean {
    return this.#deviceTables().admit(device, now);
  }

  deviceSignedIn(device: string, now: number, issuedAt?: number): boolean {
    return this.#deviceTables().signedIn(device, now, issuedAt);
  }

  listDevices(person: string, now: number, viewer: DeviceViewer): DeviceListing[] {
    return this.#deviceTables().list(person, now, viewer);
  }

  revokeDevice(
    person: string | undefined,
    id: string,
    now: number,
    viewer: DeviceViewer,
  ): Revocation {
    return this.#deviceTables().revoke(person, id, now, viewer);
  }

  revokeOtherDevices(person: string, now: number, keep?: string): string[] {
    return this.#deviceTables().revokeOthers(person, now, keep);
  }

  /**
   * Deletes everything this object holds: a deleted workspace's own index (`workspace:<id>`) goes with it. The empty
   * list stands again, so this object answers as a new one does.
   */
  async erase(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.#workspacesReady = false;
    this.#templatesReady = false;
    this.#devices = undefined;
    this.#sessionsTable();
  }

  repositoryResetId(session: string): Promise<string | undefined> {
    return this.ctx.storage.get<string>(`repository-reset-id:${session}`);
  }

  async repositoryResetCompleted(session: string, id: string): Promise<boolean> {
    return (await this.ctx.storage.get(`repository-reset:${session}:${id}`)) === true;
  }

  async completeRepositoryReset(session: string, id: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM sessions WHERE id = 'repo'");
    await this.ctx.storage.put({
      [`repository-reset:${session}:${id}`]: true,
      [`repository-reset-id:${session}`]: id,
    });
  }

  /** Records that the session was used at `at`. The first title given stays. */
  touch(id: string, at: number, title?: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (id, title, created_at, active_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         active_at = MAX(active_at, excluded.active_at),
         title = COALESCE(title, excluded.title)`,
      id,
      title ?? null,
      at,
      at,
    );
  }

  /**
   * The title the session has now, `undefined` while it has none or while the one it keeps is no title: the served
   * repository's own name, from a row made before the agent named sessions, or a name of another repository, which
   * says nothing about the work and gives the session its name again from a request.
   */
  title(id: string, repo: string): string | undefined {
    const rows = this.ctx.storage.sql.exec<StoredSession>(
      `SELECT title, named FROM sessions WHERE id = ?`,
      id,
    );
    const row = rows.toArray()[0];
    return row === undefined ? undefined : shownTitle(row, repo);
  }

  /** Gives the session a title, replacing one it had: the agent names it from its first request, and it stays. */
  setTitle(id: string, at: number, title: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (id, title, named, created_at, active_at) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, named = 1`,
      id,
      title,
      at,
      at,
    );
  }

  /** Sessions, the most recently used first, each under the title it shows, if any. */
  list(repo: string): SessionListing[] {
    const rows = this.ctx.storage.sql.exec<
      StoredSession & {
        id: string;
        created_at: number;
        active_at: number;
      }
    >(
      `SELECT id, title, named, created_at, active_at FROM sessions ORDER BY active_at DESC, id LIMIT ?`,
      MAX_LISTED,
    );
    return rows.toArray().map((row) => {
      const title = shownTitle(row, repo);
      return {
        id: row.id,
        ...(title === undefined ? {} : { title }),
        createdAt: row.created_at,
        activeAt: row.active_at,
      };
    });
  }
}

/** The directory of the workspaces people created: one object, so a person's list is one read. */
export const workspaceDirectory = (
  env: Pick<Env, "SESSION_INDEX">,
): DurableObjectStub<SessionIndex> => env.SESSION_INDEX.getByName(WORKSPACE_DIRECTORY_NAME);

/** The one index of this deployment. */
export const sessionIndex = (env: Pick<Env, "SESSION_INDEX">): DurableObjectStub<SessionIndex> =>
  env.SESSION_INDEX.getByName("index");

/** The directory that listed the shared instances, until each is erased (`SessionIndex.retireInstances`). */
export const instanceDirectory = (
  env: Pick<Env, "SESSION_INDEX">,
): DurableObjectStub<SessionIndex> => env.SESSION_INDEX.getByName("instance-directory");

/**
 * The deployment's bot templates: one object of this class, apart from every index, so no workspace owns them. A store
 * given the `source` session records it on every template it stores, so deleting that workspace deletes them.
 */
export const templateStore = (env: Pick<Env, "SESSION_INDEX">, source?: string): TemplateStore => {
  const stub = env.SESSION_INDEX.getByName("templates");
  return {
    put: async (template, code) => {
      const kept = code ?? newTemplateCode();
      await stub.putTemplate(kept, JSON.stringify(template), Date.now(), source);
      return kept;
    },
    get: async (code) => {
      const body = await stub.template(code);
      if (body === undefined) return undefined;
      try {
        return parseTemplate(JSON.parse(body));
      } catch {
        // A stored body that is no JSON is no template: it reads as absent, as a deleted one does.
        return undefined;
      }
    },
    delete: async (code) => {
      await stub.deleteTemplate(code);
    },
  };
};

/** Deletes every template the session `source` published, as deleting its workspace does. */
export const deleteTemplatesFrom = (
  env: Pick<Env, "SESSION_INDEX">,
  source: string,
): Promise<void> => env.SESSION_INDEX.getByName("templates").deleteTemplatesFrom(source);
