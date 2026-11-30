/** The stable address each workspace receives and the inbound lookup of its local part. */
export class EmailAddressDirectory {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  /**
   * Email addresses, in the directory object: each workspace's one local part, for good (src/email.ts). A random part
   * after the readable one keeps the address from being guessed from the workspace's name.
   */
  #tables() {
    const sql = this.#sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS email_addresses (
      local TEXT PRIMARY KEY,
      session TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )`);
    return sql;
  }

  /** The local part of a workspace's address: the one it was given, or a new one made from `readable`. */
  emailAddress(session: string, readable: string, at: number): string {
    const sql = this.#tables();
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
    this.#tables().exec("DELETE FROM email_addresses WHERE session = ?", session);
  }

  /** The workspace an address's local part (without its `+tag`) belongs to. */
  emailWorkspace(local: string): string | undefined {
    return this.#tables()
      .exec<{ session: string }>("SELECT session FROM email_addresses WHERE local = ?", local)
      .toArray()[0]?.session;
  }
}
