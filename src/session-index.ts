import { DurableObject } from "cloudflare:workers";
import type { InstanceId, InstanceOwner, InstanceSummary } from "./instances.ts";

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

/**
 * A word of a title that is shaped like a repository: `owner/name` in GitHub's characters — the owner's letters,
 * digits and hyphens, the name's letters, digits, hyphens, underscores and dots — as `.pi/superagent.yml` checks a
 * `repo` and `GITHUB_REPO` carries it.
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

  /** Only the directory object uses this table. Session titles stay in their own objects. */
  #instanceDirectory() {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS instances (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS instances_by_owner ON instances (owner, created_at)");
    return sql;
  }

  createInstance(owner: InstanceOwner, id: InstanceId, at: number): InstanceSummary | undefined {
    const sql = this.#instanceDirectory();
    sql.exec(
      "INSERT INTO instances (id, owner, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      id,
      owner,
      at,
    );
    return this.ownedInstance(owner, id);
  }

  ownedInstance(owner: InstanceOwner, id: InstanceId): InstanceSummary | undefined {
    return this.#instanceDirectory()
      .exec<InstanceSummary>(
        "SELECT id, created_at AS createdAt FROM instances WHERE owner = ? AND id = ?",
        owner,
        id,
      )
      .toArray()[0];
  }

  listInstances(owner: InstanceOwner): InstanceSummary[] {
    return this.#instanceDirectory()
      .exec<InstanceSummary>(
        "SELECT id, created_at AS createdAt FROM instances WHERE owner = ? ORDER BY created_at DESC, id",
        owner,
      )
      .toArray();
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

/** The one index of this deployment. */
export const sessionIndex = (
  env: Pick<Env, "SESSION_INDEX">,
  instance?: InstanceId,
): DurableObjectStub<SessionIndex> =>
  env.SESSION_INDEX.getByName(instance === undefined ? "index" : `instance:${instance}`);
