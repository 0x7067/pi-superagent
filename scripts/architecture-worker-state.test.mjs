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
  const protocol = join(dir, "src/protocol.ts");
  writeFileSync(
    protocol,
    'export const KINDS = { deliver: "test.deliver" } as const;\nexport const ACCOUNT = "test.account";\nexport const ACCOUNT_VERSION = 2;\n',
  );
  writeFileSync(
    worker,
    `import { defineDoc as durableDoc, defineTask } from "@earendil-works/pi-durable";
import { defineDoc } from "./unrelated.ts";
import { KINDS as names, KINDS as unshadowed, ACCOUNT as accountKind, ACCOUNT_VERSION as accountVersion } from "./protocol.ts";
const ACCOUNT_KEY = "account";
export const Account = durableDoc({ kind: accountKind, scope: "session", version: accountVersion, migrate(value) { return value; } });
const Pretender = defineDoc({ kind: "test.unrelated" });
export function register(storage: DurableObjectStorage) {
  const Reconcile = defineTask({ name: unshadowed.deliver, version: 1 });
  storage.put(ACCOUNT_KEY, true);
  storage.sql.exec(\`CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY)\`);
  return Reconcile;
}
export const Deliver = defineTask({ name: names.deliver, version: 3 });
function registerOther(names: { deliver: string }) {
  const Other = defineTask({ name: names.deliver, [version]: 9 });
  return Other;
}
function registerUnrelated(durableDoc: (input: unknown) => unknown) {
  return durableDoc({ kind: "test.shadowed-factory", scope: "session" });
}
const delivery = (notice: string) => defineTask({ name: \`test.delivery-\${notice}\` });
const LOCAL_KEY = "test.local";
export const Local = defineTask({ name: LOCAL_KEY, version: currentVersion() });
function registerLocal(LOCAL_KEY: string, storage: DurableObjectStorage, names: { deliver: string }) {
  const Shadowed = defineTask({ name: LOCAL_KEY });
  storage.put(LOCAL_KEY, true);
  storage.put(accountKind, true);
  storage.put(unshadowed.deliver, true);
  storage.put(names.deliver, true);
  return Shadowed;
}
`,
  );
  git("add", "src");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "fixture",
  );
  const revision = git("rev-parse", "HEAD").trim();
  writeFileSync(worker, "");
  writeFileSync(protocol, 'export const KINDS = { deliver: "wrong.current" } as const;\n');
  git("add", "src");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "empty",
  );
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
  assert.equal(result.coverage, 2);
  assert.deepEqual(result.documents, [
    {
      file: "src/worker.ts",
      line: 5,
      name: "Account",
      constructor: "defineDoc",
      kind: "test.account",
      scope: "session",
      version: 2,
      migrationDeclared: true,
    },
  ]);
  assert.deepEqual(
    result.tasks.map(({ name, kind, version }) => ({ name, kind, version })),
    [
      { name: "Reconcile", kind: "test.deliver", version: 1 },
      { name: "Deliver", kind: "test.deliver", version: 3 },
      { name: "Other", kind: "names.deliver", version: undefined },
      { name: undefined, kind: "`test.delivery-${notice}`", version: undefined },
      { name: "Local", kind: "test.local", version: "currentVersion()" },
      { name: "Shadowed", kind: "LOCAL_KEY", version: undefined },
    ],
  );
  assert.deepEqual(result.storageWrites, [
    { file: "src/worker.ts", line: 9, receiver: "storage", operation: "put", key: "account" },
    { file: "src/worker.ts", line: 26, receiver: "storage", operation: "put", key: "LOCAL_KEY" },
    { file: "src/worker.ts", line: 27, receiver: "storage", operation: "put", key: "test.account" },
    { file: "src/worker.ts", line: 28, receiver: "storage", operation: "put", key: "test.deliver" },
    {
      file: "src/worker.ts",
      line: 29,
      receiver: "storage",
      operation: "put",
      key: "names.deliver",
    },
  ]);
  assert.deepEqual(result.sqliteTables, [{ file: "src/worker.ts", line: 10, table: "accounts" }]);
});
