import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { test } from "node:test";
import { appDir, appTests, writeTestSelection } from "./app-tests.mjs";
import { exactBunCommand } from "./exact-bun.mjs";
import { detachPackageFiles } from "./exact-file-packages.mjs";
import { fixturePort, withFixturePort } from "./fixture-port.mjs";

const launcher = resolve(import.meta.dirname, "exact-build.mjs");

test("an existing Exact install keeps its native files private after another worktree links them", (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "exact-file-packages-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = resolve(root, "node_modules", "capture");
  mkdirSync(resolve(pkg, "ios"), { recursive: true });
  const source = resolve(root, "capture.swift");
  const input = resolve(pkg, "ios", "capture.swift");
  writeFileSync(source, "native input");
  writeFileSync(resolve(pkg, "package.json"), "{}");
  linkSync(source, input);
  const manifest = statSync(resolve(pkg, "package.json"));

  detachPackageFiles(pkg);
  const privateInput = statSync(input);
  assert.equal(privateInput.nlink, 1);
  assert.notEqual(privateInput.ino, statSync(source).ino);
  assert.equal(readFileSync(input, "utf8"), "native input");
  assert.equal(privateInput.mode, statSync(source).mode);

  linkSync(source, resolve(root, "other-install.swift"));
  detachPackageFiles(pkg);
  const reused = statSync(input);
  assert.equal(reused.ino, privateInput.ino);
  assert.equal(reused.ctimeMs, privateInput.ctimeMs);
  assert.equal(statSync(resolve(pkg, "package.json")).ino, manifest.ino);
});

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

test("reports a missing App test file before starting Exact", () => {
  const missing = "nonexistent-app-test-proof.test.contract";
  const result = spawnSync(process.execPath, [launcher, "test", missing], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.trim(), `exact-build: no App test file ${JSON.stringify(missing)}`);
  assert.equal(result.stdout, "");
});

test("chooses a different fixture port while the usual port is occupied", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "superagent-fixture-port-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(resolve(root, "app"));
  const primary = fixturePort(root);
  const checked = [];
  const lock = async (port, run) => {
    checked.push(port);
    return run();
  };
  const selected = () => withFixturePort(primary, lock, (port) => port);

  const otherService = createServer();
  t.after(() =>
    otherService.listening ? new Promise((answer) => otherService.close(answer)) : undefined,
  );
  const listening = once(otherService, "listening");
  otherService.listen(primary, "127.0.0.1");
  await listening;
  const alternate = await selected();
  assert.equal(checked[0], primary);
  assert.equal(checked.at(-1), alternate);
  assert.notEqual(alternate, primary);
  assert.ok(alternate >= 10000 && alternate < 20000);
  assert.equal(otherService.listening, true);

  const closed = once(otherService, "close");
  otherService.close();
  await closed;
  assert.equal(await selected(), primary);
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
    { file: "example.test.contract", name: 'quoted "word", path \\logs, and 🔑', text: authored },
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

test("cancelling during startup leaves no selected contract", { timeout: 10_000 }, async (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "app-test-startup-cancel-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const scripts = resolve(directory, "scripts");
  cpSync(import.meta.dirname, scripts, { recursive: true });
  const app = resolve(directory, "app");
  mkdirSync(resolve(app, "fixtures"), { recursive: true });
  writeFileSync(
    resolve(app, "example.test.contract"),
    'test "one browser case"\n  expect tree has "root"\n',
  );
  const startup = createServer();
  t.after(() => startup.close());
  startup.listen(0, "127.0.0.1");
  await once(startup, "listening", { signal: t.signal });
  const entered = once(startup, "connection", { signal: t.signal });
  writeFileSync(
    resolve(directory, "git"),
    '#!/usr/bin/env node\nrequire("node:net").connect(Number(process.env.APP_TEST_STARTUP_PORT), "127.0.0.1");\n',
    { mode: 0o700 },
  );
  const child = spawn(
    process.execPath,
    [resolve(scripts, "exact-build.mjs"), "test", "--case", "one browser case"],
    {
      detached: true,
      env: {
        ...process.env,
        APP_TEST_STARTUP_PORT: String(startup.address().port),
        PATH: [directory, process.env.PATH].join(delimiter),
      },
    },
  );
  t.after(() => {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  });
  // An inherited stdout pipe would otherwise keep "close" waiting for the stub command.
  const exited = once(child, "exit");
  const [probe] = await entered;
  t.after(() => probe.destroy());
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [null, "SIGTERM"]);
  assert.equal(existsSync(resolve(app, ".shards")), false);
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
