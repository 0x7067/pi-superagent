import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

// A native build records input metadata, including change time. A second
// worktree linking a file changes that metadata even when its contents match.
export function detachPackageFiles(directory) {
  const packageDir = realpathSync(directory);
  const linked = readdirSync(packageDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => resolve(entry.parentPath, entry.name))
    .filter((file) => statSync(file).nlink > 1);
  if (linked.length === 0) return;

  const staging = mkdtempSync(resolve(dirname(packageDir), ".exact-package-copy-"));
  try {
    const copy = resolve(staging, "file");
    for (const file of linked) {
      copyFileSync(file, copy);
      renameSync(copy, file);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
