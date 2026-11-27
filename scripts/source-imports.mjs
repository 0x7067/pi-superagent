import { posix } from "node:path";
import { parseSync } from "vite";

/** Static module references, including literal dynamic imports and Exact component imports. */
export function importsOf(file, source) {
  if (/\.(contract|forma)$/u.test(file))
    return [...source.matchAll(/^[\t ]*use[^\n]*? from ["']([^"']+)["']/gmu)].map((match) => ({
      specifier: match[1],
      kind: "Exact",
    }));

  const { module } = parseSync(file, source, { lang: /\.[cm]?ts$/u.test(file) ? "ts" : "js" });
  return [
    ...module.staticImports.map((entry) => ({
      specifier: entry.moduleRequest.value,
      kind:
        entry.entries.length > 0 && entry.entries.every((item) => item.isType) ? "type" : "import",
    })),
    ...module.staticExports.flatMap((entry) =>
      entry.entries.flatMap((item) =>
        item.moduleRequest
          ? [{ specifier: item.moduleRequest.value, kind: item.isType ? "type" : "re-export" }]
          : [],
      ),
    ),
    ...module.dynamicImports.flatMap(({ moduleRequest: { start, end } }) => {
      const literal = /^(["'`])([^"'`]+)\1$/u.exec(source.slice(start, end));
      return literal ? [{ specifier: literal[2], kind: "dynamic import" }] : [];
    }),
  ];
}

/** Possible tracked paths for a local import, in resolution order. */
export function localImportTargets(file, specifier, mounts) {
  if (!specifier.startsWith(".")) return [];
  let target = posix.join(posix.dirname(file), specifier.split("?")[0]);
  if (file.startsWith("app/") && target.startsWith("app/")) {
    const [, mount, ...path] = target.split("/");
    if (Object.hasOwn(mounts, mount)) target = posix.join("app", mounts[mount], ...path);
  }
  return posix.extname(target) === ""
    ? [target, target + ".ts", target + ".mjs", target + ".js", posix.join(target, "index.ts")]
    : [target];
}
