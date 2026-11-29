// On a PR, use Vitest's dependency graph for source and test changes it can own.
// App-only sources are covered by Exact. Unknown inputs may affect all Worker tests.
import { spawnSync } from "node:child_process";

const documentation = /^(?:(?:AGENTS|CLAUDE|PHILOSOPHY|PRODUCT|README)\.md|docs\/[^\n]+\.md)$/;
const source = /^(?:src|test)\/(?:[\w-]+\/)*[\w.-]+\.ts$/;
const nonWorkerInputs = new Set(["app/test-times.json", "scripts/size-limits.json"]);
// Source-boundary lint keeps App modules out of the Worker and its tests.
const appContract = /^app\/(?:[\w-]+(?:\.test)?|screens\/[\w-]+)\.contract$/;
const appSource =
  /^app\/(?:(?:app|session)\.ts|[\w-]+\.forma|(?:data|server)\/(?:[\w-]+\/)*[\w-]+\.ts)$/;

/** Select Worker tests from git's NUL-delimited, no-renames diff. Unknown inputs require the full suite. */
export function planVitest(diff) {
  if (!diff.endsWith("\0")) return { kind: "full" };
  const fields = diff.slice(0, -1).split("\0");
  if (fields.length % 2 !== 0 || fields.some((field) => field === "")) return { kind: "full" };
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = [fields[i], fields[i + 1]];
    if (documentation.test(path) || nonWorkerInputs.has(path)) continue;
    if (
      (status === "A" || status === "M" || status === "D") &&
      (appContract.test(path) || appSource.test(path))
    )
      continue;
    if ((status !== "A" && status !== "M") || !source.test(path) || path.endsWith(".d.ts"))
      return { kind: "full" };
    paths.push(path);
  }
  return paths.length === 0 ? { kind: "skip" } : { kind: "related", paths };
}

if (import.meta.main) {
  const base = process.argv[2];
  const diff =
    base &&
    spawnSync("git", ["diff", "--name-status", "--no-renames", "-z", base, "HEAD", "--"], {
      encoding: "utf8",
    });
  const plan = planVitest(diff?.status === 0 ? diff.stdout : "");
  switch (plan.kind) {
    case "skip":
      console.log("Vitest: no Worker test inputs changed");
      break;
    case "related":
      console.log("Vitest: selecting tests for changed TypeScript files");
      await runAffectedSuite(plan.paths);
      break;
    case "full":
      console.log("Vitest: change inputs require the full suite");
      runFullSuite();
      break;
  }
}

async function runAffectedSuite(paths) {
  const { createVitest, TestsNotFoundError } = await import("vitest/node");
  // Match the CLI's test environment when using Vitest's Node API.
  process.env.TEST = "true";
  process.env.VITEST = "true";
  process.env.NODE_ENV ??= "test";
  const vitest = await createVitest({ watch: false, related: paths });
  try {
    await vitest.start();
    return;
  } catch (error) {
    if (!(error instanceof TestsNotFoundError)) throw error;
  } finally {
    await vitest.close();
  }
  console.log("Vitest: selection is empty, running the full suite");
  runFullSuite();
}

function runFullSuite() {
  const result = spawnSync("pnpm", ["test"], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
