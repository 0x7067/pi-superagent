// Follows a commit on main to production: waits for its CI run and the deploy CI triggers, then checks that
// Cloudflare serves a version tagged with the commit. Prints a line when a run changes state and exits 0 only when
// the commit is live. Workflows are found by file, since their display names may change.
// Usage: node scripts/deploy-watch.mjs [commit]   (default: origin/main); with PI_SUPERAGENT_TOKEN or ADMIN_TOKEN it
// also waits until the session's own code runs the commit.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { PRODUCTION_URL, sessionSnapshot } from "./session-status.mjs";

const POLL_MS = 15_000;
// CI includes queued jobs and prerequisites before a browser shard's 30-minute job limit.
const CI_WAIT_MS = 60 * 60_000;
const DEPLOY_WAIT_MS = 30 * 60_000;
/** A deferred code update reaches a working session within its max_delay, an hour at most here. */
const SESSION_WAIT_MS = 60 * 60_000;
/** How far GitHub's timestamps of one run and the run it triggers may disagree. */
const CLOCK_SLACK_MS = 60_000;
const WRANGLER = "node_modules/.bin/wrangler";

const sha = run("git", ["rev-parse", process.argv[2] ?? "origin/main"]);
console.log(`watching ${sha.slice(0, 12)}`);

const ci = await finished("CI", "ci.yml", "push", { waitMs: CI_WAIT_MS });
// The deploy CI's latest run triggered, not one an earlier run of CI left on the same commit.
await finished("deploy", "deploy.yml", "workflow_run", {
  waitMs: DEPLOY_WAIT_MS,
  since: Date.parse(ci.updatedAt) - CLOCK_SLACK_MS,
});

const token = process.env.PI_SUPERAGENT_TOKEN || process.env.ADMIN_TOKEN;
// Cloudflare names the versions it serves only to a signed-in wrangler. Without one, the session's own version, below,
// proves the commit is live on its own; without either, nothing here can.
const live = signedIn()
  ? JSON.parse(run(WRANGLER, ["deployments", "status", "--json"])).versions
  : undefined;
if (live === undefined) {
  if (token === undefined || token === "")
    fail(
      "wrangler is not signed in (`wrangler login`, or CLOUDFLARE_API_TOKEN) and no PI_SUPERAGENT_TOKEN or ADMIN_TOKEN " +
        "is set to check the session instead",
    );
  console.log("live: not read from Cloudflare (wrangler is not signed in); the session decides");
} else {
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
}

// The Worker serving the commit does not mean the session runs it: a deploy can leave a working Durable Object on its
// old code for a while. With a token, wait for the session itself.
if (token === undefined || token === "") {
  console.log("session: not checked (set PI_SUPERAGENT_TOKEN or ADMIN_TOKEN)");
} else {
  // Always production: a merge to main deploys there, and without wrangler this session alone proves the commit live,
  // so an AGENT_URL left from a staging or local run must not answer for it.
  const base = PRODUCTION_URL;
  const deadline = Date.now() + SESSION_WAIT_MS;
  let last;
  for (;;) {
    const version = (await sessionSnapshot(base, token)).version ?? "";
    if (version !== last) console.log(`session: runs ${version || "an unreported version"}`);
    last = version;
    if (version !== "" && sha.startsWith(version)) break;
    if (Date.now() > deadline) fail(`session still runs ${version || "an unreported version"}`);
    await sleep(POLL_MS);
  }
}
// A closed WebSocket can keep Node's event loop alive.
process.exit(0);

/**
 * Waits for the newest run of `workflow` on the commit started by `event`, and created at `since` or later, to
 * complete; fails unless it succeeded, and returns it.
 */
async function finished(label, workflow, event, { waitMs, since = 0 }) {
  const deadline = Date.now() + waitMs;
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
    if (Date.now() > deadline) fail(`${label} still ${state} after ${waitMs / 60_000} minutes`);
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

/** Whether wrangler can read this account's deployments: an API token, or a login `wrangler whoami` accepts. */
function signedIn() {
  if (process.env.CLOUDFLARE_API_TOKEN) return true;
  try {
    return !/not authenticated/i.test(
      execFileSync(WRANGLER, ["whoami"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    );
  } catch {
    return false;
  }
}

/** Prints a one-line message to stderr and exits 1. */
function fail(message) {
  console.error(message);
  process.exit(1);
}
