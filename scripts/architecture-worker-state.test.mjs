import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("Worker state inventory includes nested tasks and reads a committed revision", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "worker-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "--quiet");
  mkdirSync(join(dir, "src"));
  const worker = join(dir, "src/worker.ts");
  writeFileSync(
    worker,
    `import { defineDoc as durableDoc, defineTask } from "@earendil-works/pi-durable";
import { defineDoc } from "./unrelated.ts";
const ACCOUNT_KEY = "account";
export const Account = durableDoc({ kind: "test.account", scope: "session" });
const Pretender = defineDoc({ kind: "test.unrelated" });
export function register(storage: DurableObjectStorage) {
  const Reconcile = defineTask({ name: "test.reconcile" });
  storage.put(ACCOUNT_KEY, true);
  storage.sql.exec(\`CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY)\`);
  return Reconcile;
}
const delivery = (notice: string) => defineTask({ name: \`test.delivery-\${notice}\` });
`,
  );
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  const revision = git("rev-parse", "HEAD").trim();
  writeFileSync(worker, "");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "empty");
  writeFileSync(worker, "export const changed = true;");
  const inventory = (cwd) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, "architecture-worker-state.mjs"), revision],
        {
          cwd,
          encoding: "utf8",
        },
      ),
    );
  const result = inventory(dir);
  assert.deepEqual(inventory(join(dir, "src")), result);
  assert.equal(result.revision, revision);
  assert.equal(result.coverage, 1);
  assert.deepEqual(result.documents, [
    {
      file: "src/worker.ts",
      line: 4,
      name: "Account",
      constructor: "defineDoc",
      kind: "test.account",
      scope: "session",
    },
  ]);
  assert.deepEqual(
    result.tasks.map(({ name, kind }) => ({ name, kind })),
    [
      { name: "Reconcile", kind: "test.reconcile" },
      { name: undefined, kind: "`test.delivery-${notice}`" },
    ],
  );
  assert.deepEqual(result.storageWrites, [
    { file: "src/worker.ts", line: 8, receiver: "storage", operation: "put", key: "account" },
  ]);
  assert.deepEqual(result.sqliteTables, [{ file: "src/worker.ts", line: 9, table: "accounts" }]);
});
