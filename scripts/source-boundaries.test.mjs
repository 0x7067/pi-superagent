import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

test("the device token minter can load authentication in Node", () => {
  const imported = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("./src/auth.ts")'],
    {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
    },
  );
  assert.equal(imported.status, 0, imported.stderr);
});

test("lint keeps shared app runtimes separate from the Worker", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "source-boundaries-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (name, contents) => {
    const file = resolve(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  write(".gitignore", "/node_modules\n");
  write("app/app.json", JSON.stringify({ typescript: { sources: { shared: "../src" } } }));
  write("app/app.ts", 'import "./shared/client/view"; import "./session.ts";');
  write("app/session.ts", "export const sessionSources = () => ({});");
  write("app/server/fixture.ts", 'import "../../src/worker.ts";');
  write("app/data/computer.ts", 'import "../shared/teaching-policy.ts";');
  write("app/data/view.ts", 'export type View = import("../shared/worker.ts").View;');
  write("src/teaching-policy.ts", "export const durationMs = 600_000;");
  write("src/client/view.ts", 'export { image } from "../protocol.ts";');
  write("src/protocol.ts", 'export { image } from "./image.ts";');
  write("src/image.ts", 'import type { View } from "./worker.ts"; export const image = 1;');
  write("src/worker.ts", 'import "cloudflare:workers"; export type View = string;');

  mkdirSync(resolve(root, "scripts"));
  for (const file of [
    "source-boundaries.mjs",
    "source-imports.mjs",
    "source-cycles.mjs",
    "architecture-graph.mjs",
  ])
    copyFileSync(resolve(import.meta.dirname, file), resolve(root, "scripts", file));
  symlinkSync(
    resolve(import.meta.dirname, "../node_modules"),
    resolve(root, "node_modules"),
    "dir",
  );

  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root }).status, 0);
  const check = () =>
    spawnSync(process.execPath, ["scripts/source-boundaries.mjs"], { cwd: root, encoding: "utf8" });
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);

  write("scripts/pick-module.mjs", "export const pick = (name) => import(name);");
  write("app/data/computer.ts", "void import(`../shared/teaching-policy.ts`);");
  const literal = check();
  assert.equal(literal.status, 0, literal.stderr);
  write("src/directory-import.ts", 'export { handler } from "./handlers";');
  write("src/handlers/index.js", "export const handler = 1;");
  write("src/asset.txt", "configuration");
  write("src/asset-reader.ts", 'export const load = () => import("./asset.txt?raw");');
  write("app/data/generated.ts", 'import type { Sources } from "../app.contract.d.ts";');
  const buildInputs = check();
  assert.equal(buildInputs.status, 0, buildInputs.stderr);
  write("src/handlers/index.ts", "export const handler = 2;");

  write(".gitignore", "/node_modules\n/src/ignored-runtime.js\n");
  write("src/ignored-runtime.js", "export const ignored = 1;");
  write(
    "src/missing.ts",
    'import "./ignored-runtime.js"; export const load = () => import("./missing-runtime.js");',
  );
  write("app/data/missing.ts", 'import "./missing-runtime.ts";');
  const missing = check();
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /src\/missing\.ts.*missing-runtime\.js.*does not resolve/);
  assert.match(missing.stderr, /src\/missing\.ts.*ignored-runtime\.js.*does not resolve/);
  assert.match(missing.stderr, /app\/data\/missing\.ts.*missing-runtime\.ts.*does not resolve/);
  rmSync(resolve(root, "src/missing.ts"));
  rmSync(resolve(root, "app/data/missing.ts"));

  write("src/computed.ts", 'const target = "../app/app.ts"; void import(target);');
  write(
    "app/data/computed.ts",
    "export const pick = (name: string) => import(`../shared/${name}.ts`);",
  );
  const computed = check();
  assert.equal(computed.status, 1, computed.stderr);
  assert.match(computed.stderr, /src\/computed\.ts:1.*dynamic import.*literal specifier/);
  assert.match(computed.stderr, /app\/data\/computed\.ts:1.*dynamic import.*literal specifier/);
  rmSync(resolve(root, "src/computed.ts"));
  rmSync(resolve(root, "app/data/computed.ts"));

  write("app/data/unmounted.ts", 'export { durationMs } from "../../src/teaching-policy.ts";');
  write("app/data/unmounted-type.ts", 'export type View = import("/src/worker.ts").View;');
  write("app/data/unmounted-js.ts", 'import "../../src/client/view.js";');
  write("app/data/unmounted-mjs.ts", 'void import("../../src/client/portable.mjs");');
  write("src/client/portable.mts", "export const portable = true;");
  const unmounted = check();
  assert.equal(unmounted.status, 1, unmounted.stderr);
  assert.match(unmounted.stderr, /app\/data\/unmounted\.ts.*Exact source mount/);
  assert.match(unmounted.stderr, /app\/data\/unmounted-type\.ts.*Exact source mount/);
  assert.match(unmounted.stderr, /app\/data\/unmounted-js\.ts.*Exact source mount/);
  assert.match(unmounted.stderr, /app\/data\/unmounted-mjs\.ts.*Exact source mount/);
  rmSync(resolve(root, "app/data/unmounted-js.ts"));
  rmSync(resolve(root, "app/data/unmounted-mjs.ts"));
  rmSync(resolve(root, "app/data/unmounted.ts"));
  rmSync(resolve(root, "app/data/unmounted-type.ts"));
  write("app/data/mounted-js.ts", 'import "../shared/client/view.js";');
  write("app/data/mounted-mjs.ts", 'void import("../shared/client/portable.mjs");');
  const mountedJavaScript = check();
  assert.equal(mountedJavaScript.status, 0, mountedJavaScript.stderr);

  // Verify the graph records the inferred TypeScript paths for both JavaScript specifiers.
  const commitFixture = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(commitFixture("add", ".").status, 0);
  const committed = commitFixture(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "mounted imports",
  );
  assert.equal(committed.status, 0, committed.stderr);
  const graph = spawnSync(process.execPath, ["scripts/architecture-graph.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(graph.status, 0, graph.stderr);
  const { edges } = JSON.parse(graph.stdout);
  assert.deepEqual(
    edges.filter(({ from }) => from === "src/directory-import.ts"),
    [
      {
        from: "src/directory-import.ts",
        to: "src/handlers/index.js",
        kind: "re-export",
        resolution: "local",
      },
    ],
  );
  assert.deepEqual(
    edges.filter(({ from }) => from.startsWith("app/data/mounted-")),
    [
      {
        from: "app/data/mounted-js.ts",
        to: "src/client/view.ts",
        kind: "import",
        resolution: "local",
      },
      {
        from: "app/data/mounted-mjs.ts",
        to: "src/client/portable.mts",
        kind: "dynamic import",
        resolution: "local",
      },
    ],
  );

  write("src/worker-view.ts", 'export const view = () => import("../app/app.ts");');
  write("test/app-fixture.test.ts", 'import type { Test } from "../app/server/fixture.ts";');
  write("test/absolute-view.test.ts", 'export * from "/app/app.ts";');
  write("scripts/view.mjs", 'export * from "../app/app.ts";');
  const appImports = check();
  assert.equal(appImports.status, 1, appImports.stderr);
  assert.match(appImports.stderr, /src\/worker-view\.ts imports app\/app\.ts/);
  assert.match(appImports.stderr, /test\/app-fixture\.test\.ts imports app\/server\/fixture\.ts/);
  assert.match(appImports.stderr, /test\/absolute-view\.test\.ts imports app\/app\.ts/);
  assert.match(appImports.stderr, /scripts\/view\.mjs imports app\/app\.ts/);
  rmSync(resolve(root, "src/worker-view.ts"));
  rmSync(resolve(root, "test/app-fixture.test.ts"));
  rmSync(resolve(root, "scripts/view.mjs"));
  rmSync(resolve(root, "test/absolute-view.test.ts"));

  write("src/session.ts", "export type Session = { id: string };");
  write("src/browser.ts", "export const startModelTools = true;");
  write(
    "src/browser-route.ts",
    'import type { Session } from "./session.ts"; export const route = 1;',
  );
  write("src/workspace-routes.ts", 'export { route } from "./browser-route.ts";');
  const routes = check();
  assert.equal(routes.status, 0, routes.stderr);
  write("src/browser-route.ts", 'export const route = () => import("./browser.js");');
  const routeRuntime = check();
  assert.equal(routeRuntime.status, 1, routeRuntime.stderr);
  assert.match(
    routeRuntime.stderr,
    /workspace HTTP runtime.*src\/workspace-routes\.ts -> src\/browser-route\.ts -> src\/browser\.ts/,
  );

  for (const file of [
    "src/workspace-routes.ts",
    "src/browser-route.ts",
    "src/browser.ts",
    "src/session.ts",
  ])
    rmSync(resolve(root, file));

  write("src/runtime-a.ts", 'export * from "./runtime-b.ts";');
  write("src/runtime-b.ts", 'export const later = () => import("./runtime-a.ts");');
  const cyclic = check();
  assert.equal(cyclic.status, 1, cyclic.stderr);
  assert.match(cyclic.stderr, /dependency cycle.*src\/runtime-a\.ts.*src\/runtime-b\.ts/);
  rmSync(resolve(root, "src/runtime-a.ts"));
  rmSync(resolve(root, "src/runtime-b.ts"));

  write("src/type-a.ts", 'import type { B } from "./type-b.ts"; export type A = { b: B };');
  write("src/type-b.ts", 'import type { A } from "./type-a.ts"; export type B = { a: A };');
  write(
    "src/worker.ts",
    'export type View = string; export type Report = typeof import("../app/server/fixture.ts");',
  );
  const typeCycles = check();
  assert.equal(typeCycles.status, 1, typeCycles.stderr);
  assert.match(typeCycles.stderr, /dependency cycle.*src\/type-a\.ts.*src\/type-b\.ts/);
  assert.match(typeCycles.stderr, /dependency cycle.*app\/server\/fixture\.ts.*src\/worker\.ts/);
  rmSync(resolve(root, "src/type-a.ts"));
  rmSync(resolve(root, "src/type-b.ts"));
  write("src/worker.ts", 'import "cloudflare:workers"; export type View = string;');

  write("src/schema-user.ts", 'export interface User { schema: import("./schema").Schema }');
  write(
    "src/schema.d.ts",
    'import { User } from "./schema-user.js"; export interface Schema { user?: User }',
  );
  const declarationCycle = check();
  assert.equal(declarationCycle.status, 1, declarationCycle.stderr);
  assert.match(
    declarationCycle.stderr,
    /dependency cycle.*src\/schema-user\.ts.*src\/schema\.d\.ts/,
  );
  rmSync(resolve(root, "src/schema.d.ts"));
  write(
    "src/schema/index.d.ts",
    'import { User } from "../schema-user.js"; export interface Schema { user?: User }',
  );
  const declarationIndexCycle = check();
  assert.equal(declarationIndexCycle.status, 1, declarationIndexCycle.stderr);
  assert.match(
    declarationIndexCycle.stderr,
    /dependency cycle.*src\/schema-user\.ts.*src\/schema\/index\.d\.ts/,
  );
  rmSync(resolve(root, "src/schema-user.ts"));
  rmSync(resolve(root, "src/schema"), { recursive: true });

  write("scripts/tool-a.mjs", 'export * from "./tool-b.mjs";');
  write("scripts/tool-b.mjs", 'export * from "./tool-a.mjs";');
  const toolCycle = check();
  assert.equal(toolCycle.status, 1, toolCycle.stderr);
  assert.match(toolCycle.stderr, /dependency cycle.*scripts\/tool-a\.mjs.*scripts\/tool-b\.mjs/);
  rmSync(resolve(root, "scripts/tool-a.mjs"));
  rmSync(resolve(root, "scripts/tool-b.mjs"));

  write("src/templates.ts", "export const decode = () => undefined;");
  write("src/template-directory.ts", 'export type { decode } from "./templates.ts";');
  write("src/session-index.ts", 'import "./template-directory.js";');
  const separatedTemplates = check();
  assert.equal(separatedTemplates.status, 0, separatedTemplates.stderr);
  write("src/template-directory.ts", 'export const decode = () => import("./templates.js");');
  const composedTemplates = check();
  assert.equal(composedTemplates.status, 1, composedTemplates.stderr);
  assert.match(
    composedTemplates.stderr,
    /src\/session-index\.ts -> src\/template-directory\.ts -> src\/templates\.ts/,
  );
  for (const file of ["src/session-index.ts", "src/template-directory.ts", "src/templates.ts"])
    rmSync(resolve(root, file));

  write("app/helper.ts", 'import "./server/fixture.ts";');
  write("app/data/machine.ts", 'export { sessionSources } from "../session.ts";');
  write("app/data/search.ts", 'export type Session = typeof import("../session.ts");');
  write("app/data/settings.ts", 'import "../shared/worker";');
  write("src/client/view.ts", 'export const view = () => import("../worker.ts");');
  write("src/protocol.ts", 'export * from "./client/view.ts";');
  write(
    "src/image.ts",
    'import "cloudflare:workers"; import "fs"; import "node:path"; import "@earendil-works/pi-durable/storage/sqlite/cloudflare";',
  );
  write("src/teaching-policy.ts", 'import "./worker.ts";');
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /app\/helper\.ts.*app\/server\/fixture\.ts/);
  assert.match(invalid.stderr, /app\/data\/machine\.ts.*app\/session\.ts/);
  assert.match(invalid.stderr, /app\/data\/search\.ts.*app\/session\.ts/);
  assert.match(invalid.stderr, /app\/data\/settings\.ts.*src\/worker\.ts/);
  assert.match(invalid.stderr, /src\/client\/view\.ts.*src\/worker\.ts/);
  assert.match(invalid.stderr, /src\/protocol\.ts.*src\/client\/view\.ts/);
  assert.match(invalid.stderr, /src\/image\.ts.*cloudflare:workers/);
  assert.match(invalid.stderr, /src\/image\.ts.*"fs"/);
  assert.match(invalid.stderr, /src\/image\.ts.*node:path/);
  assert.match(invalid.stderr, /src\/teaching-policy\.ts.*src\/worker\.ts/);
  assert.match(invalid.stderr, /src\/image\.ts.*pi-durable\/storage\/sqlite\/cloudflare/);
});
