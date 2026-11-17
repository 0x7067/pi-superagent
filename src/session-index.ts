import { DurableObject } from "cloudflare:workers";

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
        created_at INTEGER NOT NULL,
        active_at INTEGER NOT NULL
      )`,
    );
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

  /** The title the session was given, `undefined` while it has none. */
  title(id: string): string | undefined {
    const rows = this.ctx.storage.sql.exec<{ title: string | null }>(
      `SELECT title FROM sessions WHERE id = ?`,
      id,
    );
    return rows.toArray()[0]?.title ?? undefined;
  }

  /** Gives the session a title, replacing one it had: the agent names it from its first request. */
  setTitle(id: string, at: number, title: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (id, title, created_at, active_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title`,
      id,
      title,
      at,
      at,
    );
  }

  /** Sessions, the most recently used first. */
  list(): SessionListing[] {
    const rows = this.ctx.storage.sql.exec<{
      id: string;
      title: string | null;
      created_at: number;
      active_at: number;
    }>(
      `SELECT id, title, created_at, active_at FROM sessions ORDER BY active_at DESC, id LIMIT ?`,
      MAX_LISTED,
    );
    return rows.toArray().map((row) => ({
      id: row.id,
      ...(row.title === null ? {} : { title: row.title }),
      createdAt: row.created_at,
      activeAt: row.active_at,
    }));
  }
}

/** The one index of this deployment. */
export const sessionIndex = (env: Pick<Env, "SESSION_INDEX">): DurableObjectStub<SessionIndex> =>
  env.SESSION_INDEX.getByName("index");
