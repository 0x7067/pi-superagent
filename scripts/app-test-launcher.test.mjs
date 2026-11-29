import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { test } from "node:test";
import { appDir, appTests, writeTestSelection } from "./app-tests.mjs";
import { exactBunCommand } from "./exact-bun.mjs";

const launcher = resolve(import.meta.dirname, "exact-build.mjs");

test("named browser cases reject incomplete, unknown and mixed selections before starting Exact", () => {
  const selections = [
    { args: ["--case"], error: /repeat --case/ },
    {
      args: ["--case", "a test title reserved for the missing-case check"],
      error: /no browser case/,
    },
    { args: ["--case", "some case", "--shard", "1/3"], error: /repeat --case/ },
    { args: ["--case", "some case", "details.test.contract"], error: /repeat --case/ },
  ];

  for (const { args, error } of selections) {
    const result = spawnSync(process.execPath, [launcher, "test", ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
});

test("selections of the same case own separate files and can both read normal fixtures", (t) => {
  const cases = appTests().filter(({ text }) =>
    text.includes('pick "attach" "fixtures/photo.png"'),
  );
  assert.ok(cases.length > 0);
  const first = writeTestSelection("cases", cases.slice(0, 1));
  t.after(first.remove);
  const second = writeTestSelection("cases", cases.slice(0, 1));
  t.after(second.remove);
  const firstFile = resolve(appDir, first.file);
  const secondFile = resolve(appDir, second.file);
  assert.notEqual(firstFile, secondFile);
  const photo = readFileSync(resolve(appDir, "fixtures/photo.png"));
  for (const file of [firstFile, secondFile]) {
    assert.match(readFileSync(file, "utf8"), /pick "attach" "fixtures\/photo\.png"/);
    assert.deepEqual(readFileSync(resolve(dirname(file), "fixtures/photo.png")), photo);
  }
  first.remove();
  assert.equal(existsSync(firstFile), false);
  assert.equal(existsSync(secondFile), true);
});

test("a named selection uses the decoded title Exact reports", (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "app-test-titles-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const authored = String.raw`test  "quoted \"word\", path \\logs, and \u{1F511}"
  expect tree has "sign-in"
`;
  writeFileSync(resolve(directory, "example.test.contract"), authored);
  assert.deepEqual(appTests(directory), [
    { name: 'quoted "word", path \\logs, and 🔑', text: authored },
  ]);
});

test("Bun discovery respects the app environment and an explicit override", (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "app-test-bun-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, NODE_ENV: "development" };
  delete env.BUN;
  writeFileSync(resolve(directory, ".env"), 'BUN="/example/base-bun"\n');
  writeFileSync(
    resolve(directory, ".env.local"),
    'APP_BUN_ROOT="/example"\nBUN="$APP_BUN_ROOT/local-bun"\n',
  );

  assert.equal(exactBunCommand(env, directory), "/example/local-bun");
  assert.equal(
    exactBunCommand({ ...env, BUN: "/example/explicit" }, directory),
    "/example/explicit",
  );
});

test(
  "cancelling the configured Bun removes the selected contract",
  { timeout: 10_000 },
  async (t) => {
    const directory = mkdtempSync(resolve(tmpdir(), "app-test-cancel-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(resolve(directory, "bun"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
    const selectedBun = resolve(directory, "chosen-bun");
    writeFileSync(
      selectedBun,
      '#!/bin/sh\nfor argument; do contract=$argument; done\nprintf "%s\\n" "$contract"\nexec sleep 60\n',
      { mode: 0o700 },
    );
    const child = spawn(process.execPath, [launcher, "test", "--case", appTests()[0].name], {
      env: {
        ...process.env,
        BUN: selectedBun,
        PATH: [directory, process.env.PATH].join(delimiter),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    t.after(() => child.kill());
    const closed = once(child, "close");
    const [selection] = await once(child.stdout, "data", { signal: t.signal });
    const file = resolve(appDir, String(selection).trim());
    assert.ok(existsSync(file));

    child.kill("SIGTERM");
    const [status] = await closed;

    assert.equal(status, 143);
    assert.equal(existsSync(dirname(file)), false);
  },
);
