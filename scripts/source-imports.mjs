import { posix } from "node:path";
import { parseSync, resolveConfig } from "vite";

const {
  resolve: { extensions: runtimeExtensions },
} = await resolveConfig({ configFile: false, envFile: false, logLevel: "silent" }, "build");
const typeExtensions = [
  ".ts",
  ".tsx",
  ".d.ts",
  ...runtimeExtensions.filter((ext) => ext !== ".ts" && ext !== ".tsx"),
];

export const isSourceModule = (path) => /\.(?:[cm]?[jt]s|[jt]sx|contract|forma)$/u.test(path);

/** Imports inside expressions and types have their resolved string values on the AST. */
function expressionImports(program, onComputedImport) {
  const imports = [];
  const pending = [program];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
    } else if (node !== null && typeof node === "object") {
      if (node.type === "TSImportType" && typeof node.source?.value === "string")
        imports.push({ specifier: node.source.value, kind: "type" });
      if (node.type === "ImportExpression") {
        const argument = node.source;
        const specifier =
          argument.type === "TemplateLiteral" && argument.expressions.length === 0
            ? argument.quasis[0]?.value.cooked
            : argument.type === "Literal"
              ? argument.value
              : undefined;
        if (typeof specifier === "string") imports.push({ specifier, kind: "dynamic import" });
        else onComputedImport?.(node.start);
      }
      for (const child of Object.values(node)) pending.push(child);
    }
  }
  return imports;
}

/** Static module references, including inline import types, literal dynamic imports and Exact component imports. */
export function importsOf(file, source, onComputedImport) {
  if (/\.(contract|forma)$/u.test(file))
    return [...source.matchAll(/^[\t ]*use[^\n]*? from ["']([^"']+)["']/gmu)].map((match) => ({
      specifier: match[1],
      kind: "Exact",
    }));

  const isDeclaration = /\.d\.[cm]?ts$/u.test(file);
  const parsed = parseSync(file, source);
  const { module } = parsed;
  return [
    ...module.staticImports.map((entry) => ({
      specifier: entry.moduleRequest.value,
      kind:
        isDeclaration || (entry.entries.length > 0 && entry.entries.every((item) => item.isType))
          ? "type"
          : "import",
    })),
    ...module.staticExports.flatMap((entry) =>
      entry.entries.flatMap((item) =>
        item.moduleRequest
          ? [
              {
                specifier: item.moduleRequest.value,
                kind: isDeclaration || item.isType ? "type" : "re-export",
              },
            ]
          : [],
      ),
    ),
    ...expressionImports(parsed.program, onComputedImport),
  ];
}

/** Resolve the written path before applying Exact source mounts or inferring extensions. */
export function localImportPath(file, specifier) {
  const fromRoot = specifier.startsWith("/") && !specifier.startsWith("//");
  if (!fromRoot && !specifier.startsWith(".")) return undefined;
  const path = specifier.split("?")[0];
  return fromRoot ? posix.normalize(path).slice(1) : posix.join(posix.dirname(file), path);
}

/** Possible tracked paths for a local import, relative to its importer or the bundler root. */
export function localImportTargets(file, specifier, mounts, kind) {
  let target = localImportPath(file, specifier);
  if (target === undefined) return [];
  if (file.startsWith("app/") && target.startsWith("app/")) {
    const [, mount, ...path] = target.split("/");
    if (Object.hasOwn(mounts, mount)) target = posix.join("app", mounts[mount], ...path);
  }
  const extension = posix.extname(target);
  const typeOnly = kind === "type";
  if (/^\.[cm]?js$/u.test(extension)) {
    const base = target.slice(0, -extension.length);
    const typed = extension.replace(/js$/u, "ts");
    const source = base + typed;
    // TypeScript looks for types first. Vite prefers a real JavaScript file, then its TypeScript source.
    return typeOnly ? [source, `${base}.d${typed}`, target] : [target, source];
  }
  if (extension !== "") return [target];
  const extensions = typeOnly ? typeExtensions : runtimeExtensions;
  return [
    target,
    ...extensions.map((ext) => target + ext),
    ...extensions.map((ext) => posix.join(target, "index" + ext)),
  ];
}
