import { execFileSync } from "node:child_process";
import { dependencyCycles } from "./source-cycles.mjs";
import { importsOf, localImportTargets } from "./source-imports.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const ref = process.argv[2] ?? "HEAD";
const revision = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
const tracked = new Set(
  git("ls-tree", "-r", "--name-only", "-z", revision).split("\0").filter(Boolean),
);
const files = [...tracked].filter((path) => /\.(?:[cm]?[jt]s|contract|forma)$/u.test(path));
const modules = new Set(files);
const manifest = JSON.parse(git("show", revision + ":app/app.json"));
const edges = files.flatMap((from) =>
  importsOf(from, git("show", revision + ":" + from)).map(({ specifier, kind }) => {
    const targets = localImportTargets(from, specifier, manifest.typescript.sources);
    const to = targets.find((path) => tracked.has(path));
    const resolution =
      to === undefined
        ? targets.length === 0
          ? "external"
          : "generated or unresolved"
        : modules.has(to)
          ? "local"
          : "local resource";
    return { from, to: to ?? specifier, kind, resolution };
  }),
);

console.log(
  JSON.stringify(
    {
      revision,
      files,
      edges,
      cyclesIncludingTypes: dependencyCycles(files, edges, true),
      cyclesExcludingTypes: dependencyCycles(files, edges),
    },
    null,
    2,
  ),
);
