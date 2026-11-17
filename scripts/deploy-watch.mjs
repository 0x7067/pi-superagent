// Follows a commit on main to production: waits for its CI run and the deploy CI triggers, then checks that
// Cloudflare serves a version tagged with the commit. Prints a line when a run changes state and exits 0 only when
// the commit is live. Workflows are found by file, since their display names may change.
// Usage: node scripts/deploy-watch.mjs [commit]   (default: origin/main); with PI_SUPERAGENT_TOKEN or ADMIN_TOKEN it
// also waits until the session's own code runs the commit.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { PRODUCTION_URL, sessionSnapshot } from "./session-status.mjs";

const POLL_MS = 15_000;
const DEADLINE_MS = 30 * 60_000;
/** How far GitHub's timestamps of one run and the run it triggers may disagree. */
const CLOCK_SLACK_MS = 60_000;
const WRANGLER = "node_modules/.bin/wrangler";

const sha = run("git", ["rev-parse", process.argv[2] ?? "origin/main"]);
const deadline = Date.now() + DEADLINE_MS;
/** A deferred code update reaches a working session within its max_delay, an hour at most here. */
const sessionDeadline = Date.now() + DEADLINE_MS + 60 * 60_000;
console.log(`watching ${sha.slice(0, 12)}`);

const ci = await finished("CI", "ci.yml", "push");
// The deploy CI's latest run triggered, not one an earlier run of CI left on the same commit.
await finished("deploy", "deploy.yml", "workflow_run", Date.parse(ci.updatedAt) - CLOCK_SLACK_MS);

const live = JSON.parse(run(WRANGLER, ["deployments", "status", "--json"])).versions;
const tags = live.map(({ version_id, percentage }) => {
  const view = JSON.parse(run(WRANGLER, ["versions", "view", version_id, "--json"]));
  return { tag: view.annotations?.["workers/tag"] ?? "", percentage };
});
const serving = tags.find(({ tag }) => tag !== "" && sha.startsWith(tag));
if (serving === undefined) {
  fail(
    `production serves ${tags.map(({ tag, percentage }) => `${tag || "untagged"} (${percentage}%)`).join(", ")}`,
  );
}
console.log(`live: ${serving.tag} serves ${serving.percentage}% of traffic`);

// The Worker serving the commit does not mean the session runs it: a deploy can leave a working Durable Object on its
// old code for a while. With a token, wait for the session itself.
const token = process.env.PI_SUPERAGENT_TOKEN || process.env.ADMIN_TOKEN;
if (token === undefined || token === "") {
  console.log("session: not checked (set PI_SUPERAGENT_TOKEN or ADMIN_TOKEN)");
} else {
  const base = process.env.AGENT_URL || PRODUCTION_URL;
  let last;
  for (;;) {
    const version = (await sessionSnapshot(base, token)).version ?? "";
    if (version !== last) console.log(`session: runs ${version || "an unreported version"}`);
    last = version;
    if (version !== "" && sha.startsWith(version)) break;
    if (Date.now() > sessionDeadline)
      fail(`session still runs ${version || "an unreported version"}`);
    await sleep(POLL_MS);
  }
}
// A closed WebSocket can keep Node's event loop alive.
process.exit(0);

/**
 * Waits for the newest run of `workflow` on the commit started by `event`, and created at `since` or later, to
 * complete; fails unless it succeeded, and returns it.
 */
async function finished(label, workflow, event, since = 0) {
  let last = "";
  for (;;) {
    const runs = JSON.parse(
      run("gh", [
        "run",
        "list",
        "--workflow",
        workflow,
        "--commit",
        sha,
        "--json",
        "databaseId,event,status,conclusion,url,createdAt,updatedAt",
      ]),
    ).filter((candidate) => candidate.event === event && Date.parse(candidate.createdAt) >= since);
    // The newest run counts: a re-run of the workflow is listed first.
    const current = runs[0];
    const state = current === undefined ? "not started" : current.status;
    if (state !== last)
      console.log(`${label}: ${state}${current === undefined ? "" : ` ${current.url}`}`);
    last = state;
    if (current?.status === "completed") {
      if (current.conclusion !== "success")
        fail(`${label} ended ${current.conclusion}: ${current.url}`);
      return current;
    }
    if (Date.now() > deadline)
      fail(`${label} still ${state} after ${DEADLINE_MS / 60_000} minutes`);
    await sleep(POLL_MS);
  }
}

/** Runs a command and returns its trimmed standard output; its errors reach the terminal. */
function run(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/** Prints a one-line message to stderr and exits 1. */
function fail(message) {
  console.error(message);
  process.exit(1);
}
