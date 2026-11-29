import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

test("screen dependencies and App member writes follow their declared owners", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "size-guard-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const write = (name, contents) => {
    const file = resolve(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  write(".gitignore", "/node_modules\n");
  write("app/app.json", JSON.stringify({ typescript: { sources: {} } }));
  write("app/screens/shapes.contract", "");
  write("app/screens/parts.contract", "");
  write(
    "app/screens/chat.contract",
    `use Composer from "./composer.contract"
members App
  action quote
    setMessage("words")
component Preview
  state message = ""
  action type
    message = "local"
`,
  );
  write(
    "app/screens/composer.contract",
    `use Icon from "./parts.contract"
members App
  state message = ""
  mutation submitted as shape Ack
  action setMessage(text: string)
    message = text
  action sendMessage
    send submitted = submitPrompt(message)
`,
  );
  write("app/screens/routines.contract", 'use Shapes from "../screens/shapes.contract"\n');
  write("app/app.contract", 'use Chat from "./screens/chat.contract"\n');

  mkdirSync(resolve(root, "scripts"));
  for (const file of ["size-guard.mjs", "size-limits.json", "source-imports.mjs"])
    copyFileSync(resolve(import.meta.dirname, file), resolve(root, "scripts", file));
  write(
    "scripts/size-limits.json",
    JSON.stringify({
      default: 1500,
      files: {},
      localWrites: ["app/screens/composer.contract"],
      regions: { "app/screens/chat.contract": ["composer.contract"] },
    }),
  );
  symlinkSync(
    resolve(import.meta.dirname, "../node_modules"),
    resolve(root, "node_modules"),
    "dir",
  );
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: root }).status, 0);
  const check = () =>
    spawnSync(process.execPath, ["scripts/size-guard.mjs"], { cwd: root, encoding: "utf8" });
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);

  write("app/screens/nested/shapes.contract", "");
  write(
    "app/screens/routines.contract",
    `use Chat from "../screens/chat.contract"
use Shapes from "./nested/shapes.contract"
members App
  action leave
    nav = back(nav)
`,
  );
  write(
    "app/app.contract",
    `use Chat from "./screens/chat.contract"
routes nav
  home "/"
component App
    action changeElsewhere
        if true
            message = "words"
            send submitted = submitPrompt(message)
`,
  );
  const invalid = check();
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /routines\.contract.*app\/screens\/chat\.contract/);
  assert.match(invalid.stderr, /routines\.contract.*app\/screens\/nested\/shapes\.contract/);
  assert.match(invalid.stderr, /routines\.contract:5 writes nav, owned by app\/app\.contract/);
  assert.match(
    invalid.stderr,
    /app\/app\.contract:7 writes message, owned by .*composer\.contract/,
  );
  assert.match(
    invalid.stderr,
    /app\/app\.contract:8 writes submitted, owned by .*composer\.contract/,
  );
});
