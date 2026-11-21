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
  RETIRED_INSTANCE_PREFIX,
  type WorkspaceId,
  type WorkspaceOwner,
  type WorkspaceSummary,
  workspaceSessionName,
} from "./workspaces.ts";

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

/** How long the directory waits before it tries again to finish a workspace's deletion that a request could not. */
const DELETION_RETRY_MS = 5 * 60_000;

/**
 * How long after a new version first asks the instance directory its erasure begins: past the deploy's own check, so a
 * version that fails it and is rolled back erases nothing. The rolled-back version's alarm reads no instance.
 */
const INSTANCE_ERASURE_DELAY_MS = 15 * 60_000;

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
};

const workspaceSummary = (row: WorkspaceRow): WorkspaceSummary => {
  const title = row.name !== "" ? row.name : (row.title ?? "");
  return { id: row.id, ...(title === "" ? {} : { title }), createdAt: row.created_at };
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
      "INSERT INTO workspaces (id, owner, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
      id,
      owner,
      name,
      at,
    );
    return this.ownedWorkspace(owner, id);
  }

  ownedWorkspace(owner: WorkspaceOwner, id: WorkspaceId): WorkspaceSummary | undefined {
    const row = this.#workspaceDirectory()
      .exec<WorkspaceRow>(
        "SELECT id, name, title, created_at FROM workspaces WHERE owner = ? AND id = ? AND deleting_at IS NULL",
        owner,
        id,
      )
      .toArray()[0];
    return row === undefined ? undefined : workspaceSummary(row);
  }

  listWorkspaces(owner: WorkspaceOwner): WorkspaceSummary[] {
    return this.#workspaceDirectory()
      .exec<WorkspaceRow>(
        "SELECT id, name, title, created_at FROM workspaces WHERE owner = ? AND deleting_at IS NULL ORDER BY created_at DESC, id",
        owner,
      )
      .toArray()
      .map(workspaceSummary);
  }

  /** Every workspace's id, whoever owns it, those being erased included: what an operator's read across all walks. */
  workspaceIds(): WorkspaceId[] {
    return this.#workspaceDirectory()
      .exec<{ id: WorkspaceId }>("SELECT id FROM workspaces ORDER BY created_at, id")
      .toArray()
      .map(({ id }) => id);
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
    const row = sql
      .exec<{ deleting_at: number | null }>(
        "SELECT deleting_at FROM workspaces WHERE owner = ? AND id = ?",
        owner,
        id,
      )
      .toArray()[0];
    if (row === undefined) return "absent";
    if (row.deleting_at === null) {
      sql.exec("UPDATE workspaces SET deleting_at = ? WHERE id = ?", Date.now(), id);
      // Armed before the erasure starts: a failure, or this object's own restart, leaves it to the alarm.
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null) await this.ctx.storage.setAlarm(Date.now() + DELETION_RETRY_MS);
    }
    return (await this.#finishDeletion(id)) ? "deleted" : "pending";
  }

  /** Erases a marked workspace and removes its row; false when the erasure failed, to be tried again. */
  #finishDeletion(id: WorkspaceId): Promise<boolean> {
    return this.#deletions.run(id, async () => {
      if (this.workspaceState(id) !== "deleting") return true;
      try {
        await this.env.SESSIONS.getByName(workspaceSessionName(id)).eraseWorkspace();
      } catch (error) {
        console.error(
          JSON.stringify({
            message: "Erasing a deleted workspace failed; the directory tries again",
            workspace: id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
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
    if (left) await this.ctx.storage.setAlarm(Date.now() + DELETION_RETRY_MS);
  }

  /**
   * Shared instances are retired: each was a workspace of its own (`instance:<uuid>`), bound to one repository through a
   * GitHub App its person registered, and listed in the `instances` table of this object, the instance directory. Each
   * one is erased as a person's deletion erases a workspace (`Session.eraseWorkspace`): its chats, memory, routines,
   * triggers, pages and secrets, its computer, subagents' sandboxes and browser profile, the templates it published,
   * its email address, and its own index (`instance:<uuid>`), which held its GitHub App's credentials and its model
   * sign-ins. Its row goes after it, and once none is left this object is emptied. The Worker asks once per isolate
   * (`retireInstances` below); the erasure runs on this object's alarm, a while after the first ask
   * (`INSTANCE_ERASURE_DELAY_MS`), so a failure is tried again.
   *
   * Answers how many instances are left to erase. A session named `instance:` opens only to be erased while its row is
   * here (`instanceRetiring`), and opens nothing once it is gone.
   */
  async retireInstances(): Promise<number> {
    if (!this.#holds("instances")) return 0;
    const rows = this.ctx.storage.sql
      .exec<{ id: string; created_at: number }>(
        "SELECT id, created_at FROM instances ORDER BY created_at",
      )
      .toArray();
    if (rows.length === 0) {
      await this.#instancesErased();
      return 0;
    }
    if ((await this.ctx.storage.getAlarm()) === null) {
      console.log(
        JSON.stringify({
          message: "Erasing the retired shared instances",
          instances: rows.map(({ id, created_at }) => ({ id, createdAt: created_at })),
        }),
      );
      await this.ctx.storage.setAlarm(Date.now() + INSTANCE_ERASURE_DELAY_MS);
    }
    return rows.length;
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

  /** Erases every listed instance, one at a time; false while one could not be, to be tried again. */
  async #eraseInstances(): Promise<boolean> {
    const ids = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM instances ORDER BY created_at")
      .toArray()
      .map(({ id }) => id);
    let done = true;
    for (const id of ids) {
      try {
        await this.env.SESSIONS.getByName(`${RETIRED_INSTANCE_PREFIX}${id}`).eraseWorkspace();
      } catch (error) {
        done = false;
        console.error(
          JSON.stringify({
            message: "Erasing a retired shared instance failed; the directory tries again",
            instance: id,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        continue;
      }
      this.ctx.storage.sql.exec("DELETE FROM instances WHERE id = ?", id);
      console.log(JSON.stringify({ message: "Erased a retired shared instance", instance: id }));
    }
    if (done) await this.#instancesErased();
    return done;
  }

  /** The last instance is erased: the directory's tables go, the repositories they reserved with them. */
  async #instancesErased(): Promise<void> {
    await this.erase();
    console.log(JSON.stringify({ message: "Retired the shared instances", left: 0 }));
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
): DurableObjectStub<SessionIndex> => env.SESSION_INDEX.getByName("workspace-directory");

/** The one index of this deployment. */
export const sessionIndex = (env: Pick<Env, "SESSION_INDEX">): DurableObjectStub<SessionIndex> =>
  env.SESSION_INDEX.getByName("index");

/** The directory that listed the shared instances, until each is erased (`SessionIndex.retireInstances`). */
export const instanceDirectory = (
  env: Pick<Env, "SESSION_INDEX">,
): DurableObjectStub<SessionIndex> => env.SESSION_INDEX.getByName("instance-directory");

/** This isolate's ask: once it was answered, the directory's own alarm carries the erasure. */
let instancesAsked: Promise<void> | undefined;

/**
 * Asks the instance directory, once per isolate, to erase the retired shared instances it still lists. A deploy's
 * first request reaches every new version, so each one asks; an ask that fails is made again by the next request.
 */
export const retireInstances = (env: Pick<Env, "SESSION_INDEX">): Promise<void> =>
  (instancesAsked ??= instanceDirectory(env)
    .retireInstances()
    .then(
      () => undefined,
      (error: unknown) => {
        instancesAsked = undefined;
        console.error(
          JSON.stringify({
            message: "Asking to erase the retired shared instances failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
    ));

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
