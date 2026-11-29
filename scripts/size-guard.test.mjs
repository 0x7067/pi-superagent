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
shape Draft
  message: string

members App
  action quote
    let example = Draft(
      message = "The recipe includes ) and //",
    )
    setMessage(example.message)
component Preview
  state message = ""
  action type
    message = "local"
`,
  );
  write(
    "app/screens/composer.contract",
    `use Icon from "./parts.contract"
members App // Owns the draft
  state message = ""
  mutation submitted as shape Ack refreshes draftCache
  action setMessage(text: string)
    message = text
  action sendMessage
    send submitted = submitPrompt(message)
  resource draftCache = loadDraft() as shape Cache
  resource history-cache = loadHistory(
    message,
) as shape Cache
  state draft-title = ""
`,
  );
  write("app/screens/routines.contract", 'use Shapes from "../screens/shapes.contract"\n');
  write(
    "app/app.contract",
    `use Chat from "./screens/chat.contract"
routes nav // App history
  home "/"
`,
  );

  mkdirSync(resolve(root, "scripts"));
  for (const file of ["size-guard.mjs", "size-limits.json", "source-imports.mjs"])
    copyFileSync(resolve(import.meta.dirname, file), resolve(root, "scripts", file));
  write(
    "scripts/size-limits.json",
    JSON.stringify({
      default: 1500,
      files: {},
      regions: { "app/screens/chat.contract": ["composer.contract"] },
    }),
  );
  symlinkSync(
    resolve(import.meta.dirname, "../node_modules"),
    resolve(root, "node_modules"),
    "dir",
  );
  const git = (...args) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = () => {
    git("add", "--all");
    git("commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const validRevision = commit();
  const check = (...args) =>
    spawnSync(process.execPath, ["scripts/size-guard.mjs", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  const valid = check("--ownership");
  assert.equal(valid.status, 0, valid.stderr);
  const inventory = JSON.parse(valid.stdout);
  assert.deepEqual(inventory.declarations, [
    { kind: "state", name: "nav", path: "app/app.contract", line: 2 },
    { kind: "state", name: "message", path: "app/screens/composer.contract", line: 3 },
    { kind: "mutation", name: "submitted", path: "app/screens/composer.contract", line: 4 },
    { kind: "resource", name: "draftCache", path: "app/screens/composer.contract", line: 9 },
    { kind: "resource", name: "history-cache", path: "app/screens/composer.contract", line: 10 },
    { kind: "state", name: "draft-title", path: "app/screens/composer.contract", line: 13 },
  ]);
  assert.deepEqual(inventory.crossFileWrites, []);

  write("app/screens/nested/shapes.contract", "");
  write(
    "app/screens/routines.contract",
    `use Chat from "../screens/chat.contract"
use Shapes from "./nested/shapes.contract"
members App // A screen action
  action leave(
    value: enum<")", "//">,
  ) // parameters may span lines
    nav = back(nav)
  action leaveQuietly(
)
    nav = back(nav)
  action leaveNow(value: enum<"https://example.invalid">)
    nav = back(nav)
    draft-title = "wrong owner"
`,
  );
  write(
    "app/app.contract",
    `use Chat from "./screens/chat.contract"
routes nav // App history
  home "/"
component App // The root
    action changeElsewhere
        if true
            message = "words"
            send submitted = submitPrompt(message)
            refresh draftCache // Force a read
    mutation load as shape Ack
        refreshes draftCache, history-cache // On reply
    mutation open as shape Ack refreshes history-cache
`,
  );
  const invalid = check("--ownership");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.deepEqual(JSON.parse(invalid.stdout).crossFileWrites, [
    { name: "message", path: "app/app.contract", line: 7, owner: "app/screens/composer.contract" },
    {
      name: "submitted",
      path: "app/app.contract",
      line: 8,
      owner: "app/screens/composer.contract",
    },
    {
      name: "draftCache",
      path: "app/app.contract",
      line: 9,
      owner: "app/screens/composer.contract",
      effect: "refresh",
    },
    {
      name: "draftCache",
      path: "app/app.contract",
      line: 11,
      owner: "app/screens/composer.contract",
      effect: "refresh",
    },
    {
      name: "history-cache",
      path: "app/app.contract",
      line: 11,
      owner: "app/screens/composer.contract",
      effect: "refresh",
    },
    {
      name: "history-cache",
      path: "app/app.contract",
      line: 12,
      owner: "app/screens/composer.contract",
      effect: "refresh",
    },
    { name: "nav", path: "app/screens/routines.contract", line: 7, owner: "app/app.contract" },
    { name: "nav", path: "app/screens/routines.contract", line: 10, owner: "app/app.contract" },
    { name: "nav", path: "app/screens/routines.contract", line: 12, owner: "app/app.contract" },
    {
      name: "draft-title",
      path: "app/screens/routines.contract",
      line: 13,
      owner: "app/screens/composer.contract",
    },
  ]);
  assert.match(invalid.stderr, /routines\.contract.*app\/screens\/chat\.contract/);
  assert.match(invalid.stderr, /routines\.contract.*app\/screens\/nested\/shapes\.contract/);
  assert.match(
    invalid.stderr,
    /app\/app\.contract:7 writes message, owned by .*composer\.contract/,
  );
  assert.match(
    invalid.stderr,
    /app\/app\.contract:8 writes submitted, owned by .*composer\.contract/,
  );
  assert.match(invalid.stderr, /routines\.contract:7 writes nav, owned by app\/app\.contract/);
  assert.match(
    invalid.stderr,
    /app\/app\.contract:11 refreshes history-cache, owned by .*composer\.contract/,
  );

  const afterWrites = commit();
  const historical = check("--ownership", validRevision);
  assert.equal(historical.status, 0, historical.stderr);
  assert.deepEqual(JSON.parse(historical.stdout), { revision: validRevision, ...inventory });

  // Uncommitted edits have their own lint behavior. A revision records the saved writes.
  write("app/screens/routines.contract", "");
  const snapshot = check("--ownership", "HEAD");
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.deepEqual(JSON.parse(snapshot.stdout), {
    revision: afterWrites,
    ...JSON.parse(invalid.stdout),
  });

  const missing = check("--ownership", "no-such-revision");
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
});
