import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

test("the app selector follows mounted sources and keeps expensive selections focused", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "app-changed-test-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: root,
        stdio: "pipe",
      },
    );
  const write = (name, content = "") => {
    const file = resolve(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "-m", "fixture");
  };
  const selected = () =>
    execFileSync(process.execPath, ["scripts/app-changed.mjs", "HEAD^", "--focus"], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  write(".gitignore", "/node_modules\n");
  write(
    "app/app.json",
    JSON.stringify({
      commands: { server: ["bun", "server/fixture.ts"] },
      typescript: { sources: { shared: "../src" } },
    }),
  );
  write("app/app.ts", 'import "./data/example.ts";\n');
  const example =
    'import "../shared/example";\nimport "/src/root-source.ts";\nexport type Schema = import("../shared/schema").Schema;\n';
  write("app/data/example.ts", example);
  write("app/server/fixture.ts");
  write("app/example.test.contract");
  write("app/entry.test.contract");
  write("app/reload.test.contract");
  write("src/example.ts", "export const answer = 1;\n");
  write("src/worker-only.ts", "export const answer = 1;\n");
  write("src/root-source.ts", "export const rooted = true;\n");
  write("src/schema.d.ts", 'export { B } from "./type-b.ts";\nexport type Schema = string;\n');
  write("src/type-a.ts", 'import type { B } from "./type-b.ts";\nexport type A = B;\n');
  write("src/type-b.ts", 'import type { A } from "./type-a.ts";\nexport type B = A;\n');
  write("app/app.contract", 'use Test from "./screens/example.contract"\n');
  write("app/screens/example.contract");
  write("scripts/exact-build.mjs");
  write("sandbox/exact-setup.mjs");
  for (const file of [
    "app-changed.mjs",
    "app-tests.mjs",
    "source-imports.mjs",
    "architecture-graph.mjs",
    "source-cycles.mjs",
  ])
    copyFileSync(resolve(import.meta.dirname, file), resolve(root, "scripts", file));
  symlinkSync(
    resolve(import.meta.dirname, "../node_modules"),
    resolve(root, "node_modules"),
    "dir",
  );
  git("init", "--quiet");
  commit();

  const graph = JSON.parse(
    execFileSync(process.execPath, ["scripts/architecture-graph.mjs"], {
      cwd: root,
      encoding: "utf8",
    }),
  );
  assert.ok(
    graph.edges.some(
      ({ from, to, resolution }) =>
        from === "app/data/example.ts" && to === "src/example.ts" && resolution === "local",
    ),
  );

  assert.ok(
    graph.edges.some(
      ({ from, to, kind }) =>
        from === "app/app.contract" && to === "app/screens/example.contract" && kind === "Exact",
    ),
  );
  assert.ok(
    graph.edges.some(
      ({ from, to, kind, resolution }) =>
        from === "app/data/example.ts" &&
        to === "src/schema.d.ts" &&
        kind === "type" &&
        resolution === "local",
    ),
  );
  assert.ok(
    graph.edges.some(
      ({ from, to, kind }) =>
        from === "src/schema.d.ts" && to === "src/type-b.ts" && kind === "type",
    ),
  );
  assert.ok(
    graph.edges.some(
      ({ from, to, resolution }) =>
        from === "app/data/example.ts" && to === "src/root-source.ts" && resolution === "local",
    ),
  );
  assert.deepEqual(graph.cyclesIncludingTypes, [["src/type-a.ts", "src/type-b.ts"]]);
  assert.deepEqual(graph.cyclesExcludingTypes, []);

  write("src/worker-only.ts", "export const answer = 2;\n");
  commit();
  assert.equal(selected(), "false");

  write("app/data/example.ts", example + "export const feature = true;\n");
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/example.test.contract app/reload.test.contract",
  );

  write("src/example.ts", "export const answer = 2;\n");
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/example.test.contract app/reload.test.contract",
  );

  write("app/data/other.ts", 'import "../shared/example";');
  write("app/app.ts", 'import "./data/example.ts"; import "./data/other.ts";');
  commit();
  write("src/example.ts", "export const answer = 3;\n");
  commit();
  assert.equal(selected(), "true");

  write("app/linked.test.contract", "// covers: other\n");
  commit();
  write("src/example.ts", "export const answer = 4;\n");
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/example.test.contract app/linked.test.contract app/reload.test.contract",
  );

  write(
    "app/app.ts",
    'import "./data/example.ts"; import "./data/other.ts"; import "../src/example.ts";',
  );
  commit();
  write("src/example.ts", "export const answer = 5;\n");
  commit();
  assert.equal(selected(), "true");

  write("src/root-source.ts", "export const rooted = false;\n");
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/example.test.contract app/reload.test.contract",
  );

  write("src/schema.d.ts", "export type Schema = number;\n");
  commit();
  assert.equal(selected(), "true");

  write("src/schema.ts", "export type Schema = boolean;\n");
  commit();
  git("rm", "src/schema.ts");
  commit();
  assert.equal(selected(), "true");

  git("rm", "src/example.ts");
  commit();
  assert.equal(selected(), "true");

  write("app/entry.test.contract", 'test "entry" {}\n');
  write("app/reload.test.contract", 'test "reload" {}\n');
  write("app/example.test.contract", 'test "example" {}\n');
  write("app/linked.test.contract", '// covers: other\ntest "slow case" {}\n');
  write(
    "app/test-times.json",
    JSON.stringify({ entry: 1, reload: 1, example: 1, "slow case": 10 }),
  );
  commit();

  write("app/example.test.contract", 'test "example" {}\n// changed\n');
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/example.test.contract app/reload.test.contract",
  );

  write("app/linked.test.contract", '// covers: other\ntest "slow case" {}\n// changed\n');
  commit();
  assert.equal(
    selected(),
    "app/entry.test.contract app/linked.test.contract app/reload.test.contract",
  );
});
