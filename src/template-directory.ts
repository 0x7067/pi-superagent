/** The deployment-wide catalogue of serialized bot templates, including their workspace of origin. */
export class TemplateDirectory {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  /** The hosting object has erased its storage and can serve new requests again. */
  resetSchema(): void {
    this.#templatesReady = false;
  }

  #templatesReady = false;

  /**
   * Bot templates (src/templates.ts), kept by the one object `templateStore` names: a template outlives the bot that
   * shared it, and any workspace of the deployment reads it by its code. `source` is the session that published it,
   * so deleting that workspace deletes its templates; a row from before it was kept has none.
   */
  #tables() {
    const sql = this.#sql;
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
    this.#tables().exec(
      "INSERT INTO templates (code, body, updated_at, source) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at, source = COALESCE(templates.source, excluded.source)",
      code,
      body,
      at,
      source ?? null,
    );
  }

  template(code: string): string | undefined {
    return this.#tables()
      .exec<{ body: string }>("SELECT body FROM templates WHERE code = ?", code)
      .toArray()[0]?.body;
  }

  deleteTemplate(code: string): void {
    this.#tables().exec("DELETE FROM templates WHERE code = ?", code);
  }

  /** Deletes every template a session published: its links stop working. */
  deleteTemplatesFrom(source: string): void {
    this.#tables().exec("DELETE FROM templates WHERE source = ?", source);
  }
}
