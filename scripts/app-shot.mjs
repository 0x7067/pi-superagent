#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const [scenario, file, ...ops] = process.argv.slice(2);
if (!scenario || !file?.endsWith(".png")) {
  console.error('usage: app-shot.mjs <scenario> <file>.png ["<op>"...]');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [
    resolve(import.meta.dirname, "exact-build.mjs"),
    "shot",
    // Open the socket without advancing past the app's pending timers.
    "clock +1",
    // The app enters a tick after it opens (an `after(1, …)`): settle runs it before the wait.
    "clock settle",
    'clock until state live.status == "live" within 15000',
    "clock until state live.loaded == true within 15000",
    ...ops,
    "clock +1",
    `screenshot ${JSON.stringify(resolve(file))}`,
  ],
  { stdio: "inherit", env: { ...process.env, SUPERAGENT_FIXTURE_SCENARIO: scenario } },
);
process.exit(result.status ?? 1);
