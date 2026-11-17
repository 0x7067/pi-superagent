#!/usr/bin/env node
// One screenshot of the web app in a state the fixture backend holds, as proof of a change to what a person sees.
//   node scripts/app-shot.mjs <scenario> <file>.png ["<op>"...]
//   node scripts/app-shot.mjs s-work work.png                      the repository's first screen with work items
//   node scripts/app-shot.mjs s-alpha chat.png "tap row-title-1"   after a tap (Exact's agent operations)
// Starts the fixture (app/server/fixture.ts), has it hold the scenario, opens the app as Exact's agent does, waits for
// the session to be live, runs the operations and writes the picture. The app builds first when it is stale.
import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fixturePort } from "./fixture-port.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error(`app-shot: ${message}`);
  process.exit(1);
};
const [scenario, file, ...ops] = process.argv.slice(2);
if (scenario === undefined || file === undefined || !file.endsWith(".png"))
  fail('usage: app-shot.mjs <scenario> <file>.png ["<op>"...]');

// The port the tests use, so one build serves both: this checkout's own. The environment's PORT may be another server's.
const port = String(fixturePort(root));
const origin = `http://127.0.0.1:${port}`;
const fixture = spawn("bun", ["server/fixture.ts"], {
  cwd: resolve(root, "app"),
  stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, PORT: port },
});
// However this ends, the fixture ends with it.
process.on("exit", () => fixture.kill());
let status = 1;
{
  let held = false;
  for (let attempt = 0; attempt < 150 && !held; attempt++) {
    await new Promise((done) => setTimeout(done, 200));
    held = await fetch(`${origin}/test/mode`, {
      method: "POST",
      body: JSON.stringify({ reset: true, scenario }),
    }).then(
      (response) => response.ok,
      () => false,
    );
  }
  if (!held) fail(`the fixture did not answer on ${origin}`);
  const result = spawnSync(
    "node",
    [
      resolve(root, "scripts/exact-build.mjs"),
      "agent",
      // The agent's clock starts frozen: a millisecond runs what the first commit scheduled a commit later, which opens
      // the socket. A settle would never end on a screen with a spinner.
      "clock +1",
      'clock until state live.status == "live" within 15000',
      // The session's snapshot comes over the socket in real time, before the open conversation's view.
      "clock until state live.loaded == true within 15000",
      ...ops,
      // And one more for what the operations scheduled, so the picture shows their result.
      "clock +1",
      `screenshot ${resolve(file)}`,
    ],
    { cwd: root, stdio: "inherit", env: { ...process.env, AGENT_URL: origin } },
  );
  status = result.status ?? 1;
}
process.exit(status);
