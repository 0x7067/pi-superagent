import { execFileSync } from "node:child_process";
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

function cycles(includeTypes) {
  const graph = new Map(files.map((file) => [file, new Set()]));
  for (const { from, to, kind, resolution } of edges) {
    if (resolution === "local" && (includeTypes || kind !== "type")) graph.get(from).add(to);
  }

  const visited = new Map();
  const active = new Set();
  const stack = [];
  const groups = [];

  // Tarjan's algorithm finds the strongly connected components in one traversal.
  function visit(file) {
    const index = visited.size;
    const state = { index, low: index };
    visited.set(file, state);
    active.add(file);
    stack.push(file);
    for (const next of graph.get(file)) {
      const neighbor = visited.get(next);
      if (neighbor === undefined) {
        visit(next);
        state.low = Math.min(state.low, visited.get(next).low);
      } else if (active.has(next)) {
        state.low = Math.min(state.low, neighbor.index);
      }
    }
    if (state.low !== index) return;

    const component = [];
    let member;
    do {
      member = stack.pop();
      active.delete(member);
      component.push(member);
    } while (member !== file);
    if (component.length > 1 || graph.get(file).has(file)) groups.push(component.sort());
  }

  for (const file of files) {
    if (!visited.has(file)) visit(file);
  }
  return groups.sort((left, right) => left[0].localeCompare(right[0]));
}

console.log(
  JSON.stringify(
    {
      revision,
      files,
      edges,
      cyclesIncludingTypes: cycles(true),
      cyclesExcludingTypes: cycles(false),
    },
    null,
    2,
  ),
);
