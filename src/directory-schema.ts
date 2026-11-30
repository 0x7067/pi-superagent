/** Whether a legacy directory table exists without creating it on a new deployment. */
export function hasTable(sql: SqlStorage, table: string): boolean {
  return (
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray()
      .length === 1
  );
}
