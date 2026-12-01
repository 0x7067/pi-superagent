import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readSandboxBuild, sandboxReleaseTag } from "./sandbox-release.mjs";

const name = "test-sandbox-verify";
const account = "1".repeat(32);
const otherAccount = "2".repeat(32);
const base = `/v4/accounts/${account}`;
const script = `${base}/workers/scripts/${name}`;
const statusPath = `${script}/deployments`;
const apps = `${base}/containers/dash/applications`;
const nextPage = `${apps}?page_token=second`;
const token = "offline-token";
const active = (...versions) => ({ versions });
const version = (version_id = "current", percentage = 100) => ({ version_id, percentage });
const success = (...deployments) => ({ success: true, errors: [], result: { deployments } });
const rejection = (...codes) => ({
  success: false,
  errors: codes.map((code) => ({ code, message: "An API error" })),
});
const configPath = "dist-sandboxes/worker/wrangler.json";
const target = () => ["-c", resolve(configPath), "--env=", "--name", name];
const record = (root, event) =>
  appendFileSync(join(root, "events.jsonl"), JSON.stringify(event) + "\n");

if (process.env.SANDBOX_DEPLOY_TEST_PORT) {
  // Block all actual outbound connections, except to this test's Cloudflare API fixture.
  const require = createRequire(import.meta.url);
  const socket = require("node:net").Socket.prototype;
  const connect = socket.connect;
  socket.connect = function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : args;
    assert.equal(options.host, "127.0.0.1");
    assert.equal(String(options.port), process.env.SANDBOX_DEPLOY_TEST_PORT);
    return connect.apply(this, args);
  };
  const commands = require("node:child_process");
  const { execFileSync: originalExec, spawnSync: originalSpawn } = commands;
  const sandboxWrangler = resolve("node_modules/.bin/wrangler");
  const binary = fileURLToPath(new URL("../node_modules/.bin/wrangler", import.meta.url));
  commands.execFileSync = (command, args, options) => {
    if (command === resolve("node_modules/.bin/vite")) {
      assert.equal(options.env.CLOUDFLARE_ENV, "verify");
      return;
    }
    if (command === "node" && args[0] === resolve("scripts/pin-sandbox-image.mjs")) {
      record(process.cwd(), "pin");
      return;
    }
    return originalExec(command === sandboxWrangler ? binary : command, args, options);
  };
  commands.spawnSync = (command, args, options) => {
    if (command !== sandboxWrangler) return originalSpawn(command, args, options);
    assert.equal(args[0], "deploy");
    assert.deepEqual(args.slice(1, 1 + target().length), target());
    assert.equal(options.env.CLOUDFLARE_ENV, undefined);
    record(process.cwd(), "deploy");
    return { status: 0, stdout: "", stderr: "" };
  };
  syncBuiltinESMExports();
} else {
  async function deploy(t, fixture, ...flags) {
    const root = mkdtempSync(join(tmpdir(), "sandbox-deploy-"));
    const server = createServer((request, response) => {
      const path = request.url;
      record(root, path);
      response.setHeader("Content-Type", "application/json");
      if (request.method !== "GET" || request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end(JSON.stringify(rejection(10000)));
      } else if (path === statusPath) {
        if (fixture.transport) return request.socket.destroy();
        response.writeHead(fixture.http ?? 200).end(fixture.raw ?? JSON.stringify(fixture.body));
      } else if (path === apps) {
        response.end(
          JSON.stringify({
            success: true,
            result: [],
            result_info: { next_page_token: "second" },
          }),
        );
      } else if (path === nextPage) {
        response.writeHead(fixture.applicationsHttp ?? 200).end(
          JSON.stringify(
            fixture.applications ?? {
              success: true,
              result: fixture.missing ? [] : [{ name: "browser" }],
            },
          ),
        );
      } else if (path.startsWith(`${script}/versions/`)) {
        const id = path.split("/").at(-1);
        response.writeHead(fixture.versionHttp ?? 200).end(
          JSON.stringify({
            success: true,
            result: fixture.version ?? {
              id,
              annotations: { "workers/tag": fixture.tag ?? builtTag },
            },
          }),
        );
      } else {
        response.writeHead(500).end(JSON.stringify(rejection(10000)));
      }
    });
    t.after(() => {
      server.close();
      rmSync(root, { recursive: true, force: true });
    });
    function write(path, value) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, value);
    }
    function git(...args) {
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: root, stdio: "ignore" },
      );
    }
    write(".wrangler/deploy/config.json", JSON.stringify({ configPath: "../../" + configPath }));
    write("wrangler.json", JSON.stringify({ name: "wrong-worker", account_id: otherAccount }));
    write(
      ".env",
      `CLOUDFLARE_ENV=wrong\n${fixture.overrideName === undefined ? "" : `WRANGLER_CI_OVERRIDE_NAME=${fixture.overrideName}\n`}`,
    );
    write(
      configPath,
      JSON.stringify({
        name,
        account_id: account,
        main: "index.js",
        compatibility_date: "2026-01-01",
        no_bundle: true,
        containers: [{ name: "browser", class_name: "Browser", image: "example.invalid/test:1" }],
        durable_objects: { bindings: [{ name: "BROWSER", class_name: "Browser" }] },
        exports: { Browser: { type: "durable-object", storage: "sqlite" } },
        env: { wrong: { name: "wrong-worker", account_id: otherAccount } },
      }),
    );
    write("dist-sandboxes/worker/index.js", "export default {};");
    write("browser/Dockerfile", "FROM scratch\n");
    write("events.jsonl", "");
    git("init", "--quiet");
    git("add", "browser");
    git("commit", "--quiet", "-m", "fixture");
    const builtTag = await sandboxReleaseTag(readSandboxBuild(root), true);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./deploy-sandboxes.mjs", import.meta.url)), "--pin", ...flags],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: root,
          CI: "true",
          WRANGLER_SEND_METRICS: "false",
          CLOUDFLARE_API_TOKEN: token,
          CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${port}/v4`,
          CLOUDFLARE_ACCOUNT_ID: otherAccount,
          CLOUDFLARE_ENV: "verify",
          NODE_OPTIONS: `--import ${import.meta.url}`,
          SANDBOX_DEPLOY_TEST_PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk;
      });
    const [status] = await once(child, "close");
    const events = readFileSync(join(root, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    return { status, output, events };
  }

  for (const [scenario, fixture, leavesLive, versions = 1] of [
    [
      "the current release uses the first API deployment and the second container page",
      { body: success(active(version()), active(version("older"))) },
      true,
    ],
    ["a changed release", { body: success(active(version())), tag: "old-tag" }, false],
    [
      "an untagged release",
      { body: success(active(version())), version: { id: "current" } },
      false,
    ],
    ["a missing container application", { body: success(active(version())), missing: true }, false],
    [
      "a split deployment",
      { body: success(active(version("current", 50), version("other", 50))) },
      false,
      2,
    ],
    ["no deployments", { body: success() }, false, 0],
    ["a missing Worker", { http: 404, body: rejection(10007) }, false, 0],
    ["a missing legacy environment", { http: 400, body: rejection(10090) }, false, 0],
  ]) {
    test(scenario, async (t) => {
      const { status, output, events } = await deploy(t, fixture);
      assert.equal(status, 0, output);
      const reads = ["current", "other"].slice(0, versions).map((id) => `${script}/versions/${id}`);
      assert.equal(events[0], statusPath, output);
      assert.deepEqual(events.slice(1, 1 + versions).sort(), reads);
      assert.deepEqual(events.slice(1 + versions), [
        apps,
        nextPage,
        ...(leavesLive ? [] : ["pin", "deploy"]),
      ]);
    });
  }

  test("dry run does not upload a known absent Worker", async (t) => {
    const { status, output, events } = await deploy(
      t,
      { http: 404, body: rejection(10007) },
      "--dry-run",
    );
    assert.equal(status, 0, output);
    assert.deepEqual(events, [statusPath, apps, nextPage]);
  });

  test("a matching Wrangler CI name override still checks and deploys the generated Worker", async (t) => {
    const { status, output, events } = await deploy(t, { body: success(), overrideName: name });
    assert.equal(status, 0, output);
    assert.deepEqual(events, [statusPath, apps, nextPage, "pin", "deploy"]);
  });

  test("a Wrangler CI name override from dotenv cannot deploy a different Worker", async (t) => {
    const { status, events } = await deploy(t, { body: success(), overrideName: "wrong-worker" });
    assert.equal(status, 1);
    assert.deepEqual(events, []);
  });

  const deployed = success(active(version()));
  const view = `${script}/versions/current`;
  for (const [fault, fixture, reads = []] of [
    ["transport failure", { transport: true }],
    [
      "authentication failure carrying a Worker-missing code",
      { http: 403, body: rejection(10007) },
    ],
    ["rate limiting carrying a Worker-missing code", { http: 429, body: rejection(10007) }],
    ["server failure carrying a Worker-missing code", { http: 503, body: rejection(10007) }],
    ["bare 404", { http: 404, body: {} }],
    ["secondary Worker-missing code", { http: 404, body: rejection(10020, 10007) }],
    ["non-JSON API response", { raw: "Service unavailable" }],
    ["missing deployment list", { body: { success: true, result: {} } }],
    ["empty versions in a present deployment", { body: success(active()) }],
    ["missing traffic percentage", { body: success(active({ version_id: "current" })) }],
    [
      "unsuccessful HTTP status carrying an empty successful deployment list",
      { http: 503, body: success() },
    ],
    [
      "a malformed container page",
      { body: success(), applications: { success: true } },
      [apps, nextPage],
    ],
    ...[[], "unexpected metadata"].map((result_info) => [
      "malformed pagination metadata",
      { body: deployed, applications: { success: true, result: [], result_info } },
      [view, apps, nextPage],
    ]),
    ...[[{ code: 10007 }], {}].map((errors) => [
      "an invalid container success envelope",
      { body: deployed, applications: { success: true, result: [], errors } },
      [view, apps, nextPage],
    ]),
    ...[
      {},
      { id: "wrong-version" },
      { id: "current", annotations: [] },
      { id: "current", annotations: { "workers/tag": 1 } },
    ].map((version) => ["a malformed Worker version", { body: deployed, version }, [view]]),
    ["an HTTP error with a success Worker version", { body: deployed, versionHttp: 503 }, [view]],
    [
      "an HTTP error with a success container page",
      { body: deployed, applicationsHttp: 503 },
      [view, apps, nextPage],
    ],
    [
      "a repeated container page token",
      {
        body: success(),
        applications: { success: true, result: [], result_info: { next_page_token: "second" } },
      },
      [apps, nextPage],
    ],
  ]) {
    test(`does not touch sandboxes on ${fault}`, async (t) => {
      const { status, output, events } = await deploy(t, fixture);
      assert.equal(status, 1, output);
      assert.deepEqual(events, [statusPath, ...reads]);
    });
  }
}
