#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const [scenario, file, ...ops] = process.argv.slice(2);
if (!scenario || !file?.endsWith(".png")) {
  console.error('usage: app-shot.mjs <scenario> <file>.png ["<op>"...]');
  process.exit(1);
}

// The operations that set the environment (`prefer`, `resize`) and lead the list apply as the app opens, before the
// clock settles, as a device would have them. The clock stands still between steps, so one applied later starts every
// transition it changes (a colour scheme fades each `transition`ed colour) and the picture shows that transition's
// first frame. `epoch`, `time-zone` and `locale`, anywhere in the list, are the drive's own clock, zone and locale, as
// a test file's lines are, so a fixture's fixed times read as they would on that day.
const pinned = ops.filter((op) => /^(epoch|time-zone|locale)\s/.test(op));
const flags = pinned.flatMap((op) => {
  const [key, ...value] = op.split(/\s+/);
  return [`--${key}`, value.join(" ")];
});
const rest = ops.filter((op) => !pinned.includes(op));
const lead = rest.findIndex((op) => !/^(prefer|resize)\s/.test(op));
const environment = lead === -1 ? rest : rest.slice(0, lead);
const steps = lead === -1 ? [] : rest.slice(lead);

const result = spawnSync(
  process.execPath,
  [
    resolve(import.meta.dirname, "exact-build.mjs"),
    "shot",
    ...flags,
    ...environment,
    // Open the socket without advancing past the app's pending timers.
    "clock +1",
    // The app enters a tick after it opens (an `after(1, …)`): settle runs it before the wait.
    "clock settle",
    'clock until state live.status == "live" within 15000',
    "clock until state live.loaded == true within 15000",
    ...steps,
    "clock +1",
    `screenshot ${JSON.stringify(resolve(file))}`,
  ],
  { stdio: "inherit", env: { ...process.env, SUPERAGENT_FIXTURE_SCENARIO: scenario } },
);
process.exit(result.status ?? 1);
