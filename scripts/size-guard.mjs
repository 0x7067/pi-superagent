// Fails when a source file under app/ or src/ grows past its ceiling, or a screen uses another screen's file.
// Usage: node scripts/size-guard.mjs (run by `pnpm lint`); `--print` lists each file's lines beside its ceiling.
//
// Several agents change this repository at once, and their changes collide in a file every feature appends to
// (AGENTS.md, "Where code goes"). The ceilings in scripts/size-limits.json keep such a file from growing back: a file
// without one may hold `default` lines. A ceiling only goes down: a change that splits a file lowers it to the new
// size plus a tenth, and a change that would raise one moves its code to the feature's own file instead.
//
// A file in app/screens/ uses only the shapes, the leaf components, Exact's packages and the regions `regions` names
// for it (the chat's composer, approval card, details panel and computer); what a screen shares with another reaches
// it through the root's `provide`, so one screen's change never reaches into another's file.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { importsOf, localImportTargets } from "./source-imports.mjs";

const root = resolve(import.meta.dirname, "..");
const limits = JSON.parse(readFileSync(join(root, "scripts/size-limits.json"), "utf8"));
const mounts = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8")).typescript.sources;
const SOURCE = /\.(?:ts|mts|mjs|js|contract|forma)$/;
const SHARED_SCREEN_FILES = ["shapes.contract", "parts.contract"];

const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "app", "src"],
  {
    cwd: root,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter((path) => SOURCE.test(path));

const problems = [];
const rows = [];
for (const path of files) {
  let text;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch {
    continue; // listed by git, deleted in the working tree
  }
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const ceiling = limits.files[path] ?? limits.default;
  rows.push({ path, lines, ceiling });
  if (lines > ceiling)
    problems.push(
      `${path}: ${lines} lines, past its ceiling of ${ceiling}. Move a feature's code to its own file ` +
        `(AGENTS.md, "Where code goes") rather than raising the ceiling.`,
    );
  if (path.startsWith("app/screens/") && path.endsWith(".contract")) {
    const allowed = new Set(
      [...SHARED_SCREEN_FILES, ...(limits.regions[path] ?? [])].map(
        (file) => `app/screens/${file}`,
      ),
    );
    for (const { specifier } of importsOf(path, text)) {
      const [target] = localImportTargets(path, specifier, mounts);
      if (target !== undefined && !allowed.has(target))
        problems.push(
          `${path} uses ${target}: a screen shares shapes.contract, parts.contract and its declared regions; ` +
            "state shared across screens comes through the root's `provide`.",
        );
    }
  }
}
for (const path of Object.keys(limits.files))
  if (!rows.some((row) => row.path === path))
    problems.push(`scripts/size-limits.json names ${path}, which is gone: remove its ceiling.`);

if (process.argv.includes("--print"))
  for (const { path, lines, ceiling } of rows.toSorted((a, b) => b.lines - a.lines).slice(0, 30))
    console.log(`${String(lines).padStart(6)} / ${String(ceiling).padEnd(6)} ${path}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`size-guard: ${problem}`);
  process.exit(1);
}
