import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

const tag = "eb43ea75451c";

if (process.env.DEPLOY_WATCH_TEST_CLOCK === "1") {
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
        const completed = now >= (ci ? ciFinished : deployFinished);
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
      const version = now >= sessionUpdated ? tag : "old-release";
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
  test("the deployment watcher gives CI, deploy and session updates separate windows", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", import.meta.filename, "scripts/deploy-watch.mjs", tag],
      {
        cwd: new URL("../", import.meta.url),
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...process.env,
          DEPLOY_WATCH_TEST_CLOCK: "1",
          CLOUDFLARE_API_TOKEN: "",
          PI_SUPERAGENT_TOKEN: "test-token",
        },
      },
    );

    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /CI: completed/);
    assert.match(result.stdout, /deploy: completed/);
    assert.match(result.stdout, new RegExp(`live: ${tag} serves 100% of traffic`));
    assert.match(result.stdout, new RegExp(`session: runs ${tag}`));
  });
}
