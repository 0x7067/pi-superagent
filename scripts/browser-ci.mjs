// A merge can have a different commit but the same files as GitHub's tested PR merge.
// Use only GitHub's job metadata. Never download or execute a PR artifact on main.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { appTests } from "./app-tests.mjs";

const maxShards = 4;
export function plan(app, cases) {
  if (app === "false") return [];
  const files = app === "true" ? [] : app.split(" ");
  const size = files.length
    ? cases.filter((t) => files.includes("app/" + t.file)).length
    : cases.length;
  // Small selections share one startup. Limit the number of concurrent builds on the pool.
  const count = Math.min(maxShards, Math.max(1, Math.ceil(size / 15)));
  return Array.from({ length: count }, (_, i) => i + 1);
}

export function covered(jobs, tree) {
  for (let i = 1; i <= maxShards; i++) {
    if (
      !jobs.some(
        (job) =>
          job.conclusion === "success" && job.name === `app-test (${i}/${maxShards}) full ${tree}`,
      )
    )
      return false;
  }
  return true;
}

async function verifiedMerge(tree) {
  const { GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token } = process.env;
  const [, base, head, ...extra] = git("rev-list", "--parents", "-1", "HEAD").split(" ");
  if (!head || extra.length || base !== process.env.BASE) return false;
  const get = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/actions/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return response.json();
  };
  const { workflow_runs } = await get(
    `workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${head}&per_page=1`,
  );
  const run = workflow_runs[0];
  if (
    run?.head_repository?.full_name !== repo ||
    run.head_sha !== head ||
    run.event !== "pull_request" ||
    run.conclusion !== "success"
  )
    return false;
  const { jobs } = await get(`runs/${run.id}/attempts/${run.run_attempt}/jobs`);
  if (!covered(jobs, tree)) return false;
  console.log(`All browser shards passed for tree ${tree} in ${run.html_url}`);
  return true;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

if (import.meta.main) {
  const app = process.argv[2];
  const tree = git("rev-parse", "HEAD^{tree}");
  const full = app === "true";
  const reuse =
    full &&
    process.env.GITHUB_EVENT_NAME === "push" &&
    process.env.GITHUB_RUN_ATTEMPT === "1" &&
    (await verifiedMerge(tree).catch((error) => {
      console.warn(error.message);
      return false;
    }));
  const shards = reuse ? [] : plan(app, appTests());
  const label = full ? "full " + tree : "focused";
  const files = full || app === "false" ? "" : app;
  if (files && !files.split(" ").every((file) => /^app\/[\w-]+\.test\.contract$/.test(file)))
    throw new Error("Unexpected browser selection");
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `shards=${JSON.stringify(shards)}\ncount=${shards.length}\nlabel=${label}\nfiles=${files}\n`,
  );
}
