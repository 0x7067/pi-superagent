import type { PageFile, PageStore } from "./pages.ts";

/** Below the 2 MB a row of a Durable Object's SQLite holds. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * Snapshots in the session's own SQLite, beside pi-durable's tables: a page outlives the workspace's computer and is
 * deleted with the workspace. pi-durable stores JSON documents and offers no store for bytes, so the Library document
 * (src/pages.ts) holds what a page is and this table holds its files.
 */
export function sqlitePageStore(storage: DurableObjectStorage): PageStore {
  const sql = storage.sql;
  sql.exec(
    `CREATE TABLE IF NOT EXISTS page_files (
      item TEXT NOT NULL,
      version INTEGER NOT NULL,
      path TEXT NOT NULL,
      chunk INTEGER NOT NULL,
      type TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (item, version, path, chunk)
    )`,
  );
  return {
    put: async (item, version, files) => {
      storage.transactionSync(() => {
        sql.exec(`DELETE FROM page_files WHERE item = ? AND version = ?`, item, version);
        for (const file of files) {
          // An empty file is one empty chunk, so it is still found.
          const count = Math.max(1, Math.ceil(file.bytes.byteLength / CHUNK_BYTES));
          for (let chunk = 0; chunk < count; chunk++) {
            const part = file.bytes.slice(chunk * CHUNK_BYTES, (chunk + 1) * CHUNK_BYTES);
            sql.exec(
              `INSERT INTO page_files (item, version, path, chunk, type, bytes) VALUES (?, ?, ?, ?, ?, ?)`,
              item,
              version,
              file.path,
              chunk,
              file.type,
              part.buffer,
            );
          }
        }
      });
    },
    get: async (item, version, path) => {
      const rows = sql
        .exec<{ type: string; bytes: ArrayBuffer }>(
          `SELECT type, bytes FROM page_files WHERE item = ? AND version = ? AND path = ? ORDER BY chunk`,
          item,
          version,
          path,
        )
        .toArray();
      if (rows.length === 0) return undefined;
      const size = rows.reduce((sum, row) => sum + row.bytes.byteLength, 0);
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const row of rows) {
        bytes.set(new Uint8Array(row.bytes), at);
        at += row.bytes.byteLength;
      }
      return { path, type: rows[0]!.type, bytes } satisfies PageFile;
    },
    prune: async (item, below) => {
      if (below === undefined) sql.exec(`DELETE FROM page_files WHERE item = ?`, item);
      else sql.exec(`DELETE FROM page_files WHERE item = ? AND version < ?`, item, below);
    },
  };
}
