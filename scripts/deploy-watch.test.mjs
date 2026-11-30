import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

const tag = "eb43ea75451c";

const stalled = process.env.DEPLOY_WATCH_TEST_CLOCK;

if (stalled !== undefined) {
  const require = createRequire(import.meta.url);
  const timers = require("node:timers/promises");
  const commands = require("node:child_process");
  const minute = 60_000;
  const start = Date.UTC(2026, 10, 29, 15);
  const ciFinished = start + 35 * minute;
  const deployFinished = ciFinished + 25 * minute;
  const sessionUpdated = deployFinished + 59 * minute;
  let now = start;

  Object.defineProperty(Date, "now", { value: () => now });
  process.on("exit", () => writeSync(1, `Minutes elapsed: ${(now - start) / minute}\n`));
  timers.setTimeout = async () => {
    now += minute;
  };

  commands.execFileSync = (command, args) => {
    switch (command) {
      case "git":
        return tag;
      case "gh": {
        const workflow = args[args.indexOf("--workflow") + 1];
        assert.ok(workflow === "ci.yml" || workflow === "deploy.yml");
        const ci = workflow === "ci.yml";
        const phase = ci ? "CI" : "deploy";
        const completed = stalled !== phase && now >= (ci ? ciFinished : deployFinished);
        return JSON.stringify([
          {
            event: ci ? "push" : "workflow_run",
            status: completed ? "completed" : "in_progress",
            conclusion: completed ? "success" : null,
            createdAt: new Date(ci ? start : ciFinished).toISOString(),
            updatedAt: new Date(ci ? ciFinished : deployFinished).toISOString(),
            url: `https://example.test/${workflow}`,
          },
        ]);
      }
      case "node_modules/.bin/wrangler":
        switch (args[0]) {
          case "whoami":
            return "Signed in";
          case "deployments":
            return JSON.stringify({ versions: [{ version_id: "release", percentage: 100 }] });
          case "versions":
            return JSON.stringify({ annotations: { "workers/tag": tag } });
        }
    }
    assert.fail(`Unexpected command: ${command} ${args.join(" ")}`);
  };

  globalThis.WebSocket = class {
    addEventListener(event, callback) {
      if (event !== "message") return;
      const version = stalled !== "session" && now >= sessionUpdated ? tag : "old-release";
      queueMicrotask(() =>
        callback({
          data: JSON.stringify({ type: "session.snapshot", session: { version } }),
        }),
      );
    }
    close() {}
  };
  syncBuiltinESMExports();
} else {
  const watch = (scenario) =>
    spawnSync(
      process.execPath,
      ["--import", import.meta.filename, "scripts/deploy-watch.mjs", tag],
      {
        cwd: new URL("../", import.meta.url),
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          DEPLOY_WATCH_TEST_CLOCK: scenario,
          CLOUDFLARE_API_TOKEN: "",
          PI_SUPERAGENT_TOKEN: "test-token",
        },
      },
    );

  test("the deployment watcher gives CI, deploy and session updates separate windows", () => {
    const result = watch("success");
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /CI: completed/);
    assert.match(result.stdout, /deploy: completed/);
    assert.match(result.stdout, new RegExp(`live: ${tag} serves 100% of traffic`));
    assert.match(result.stdout, new RegExp(`session: runs ${tag}`));
  });

  for (const [phase, timeoutMessage, deadline] of [
    ["CI", /CI still in_progress after 60 minutes/u, 60],
    ["deploy", /deploy still in_progress after 30 minutes/u, 35 + 30],
    ["session", /session still runs old-release/u, 35 + 25 + 60],
  ]) {
    test(`the deployment watcher times out when ${phase} remains pending`, () => {
      const result = watch(phase);
      assert.equal(result.status, 1, result.error?.message ?? result.stdout);
      assert.match(result.stderr, timeoutMessage);
      const elapsed = Number(result.stdout.match(/^Minutes elapsed: (\d+)$/m)?.[1]);
      assert.ok(
        elapsed >= deadline && elapsed <= deadline + 1,
        `Expected timeout at minute ${deadline} or the next poll, got ${elapsed}`,
      );
    });
  }
}
