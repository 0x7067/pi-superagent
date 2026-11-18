// On a PR, use Vitest's dependency graph for source and test changes it can own.
// Everything else may be an input the graph cannot see, so run the full suite.
import { spawnSync } from "node:child_process";
import { createVitest, TestsNotFoundError } from "vitest/node";

const base = process.argv[2];
const diff =
  base &&
  spawnSync("git", ["diff", "--name-status", "--no-renames", "-z", base, "HEAD", "--"], {
    encoding: "utf8",
  });
const fields = diff?.status === 0 ? diff.stdout.split("\0").slice(0, -1) : [];
const paths = fields.filter((_, index) => index % 2 === 1);

const documentation = /^(?:(?:AGENTS|CLAUDE|PHILOSOPHY|PRODUCT|README)\.md|docs\/[^\n]+\.md)$/;
const source = /^(?:src|test)\/(?:[\w-]+\/)*[\w.-]+\.ts$/;
if (paths.length > 0 && paths.every((path) => documentation.test(path))) {
  console.log("Vitest: documentation-only change");
} else if (
  paths.length > 0 &&
  fields.every((value, index) =>
    index % 2 === 0
      ? value === "A" || value === "M"
      : source.test(value) && !value.endsWith(".d.ts"),
  )
) {
  console.log("Vitest: selecting tests for changed TypeScript files");
  await runAffectedSuite(paths);
} else {
  console.log("Vitest: change inputs require the full suite");
  runFullSuite();
}

async function runAffectedSuite(paths) {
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
