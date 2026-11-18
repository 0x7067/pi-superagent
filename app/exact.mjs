#!/bin/sh
":"; //; exec bun "$0" "$@"
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const result = spawnSync(
  "node",
  [resolve(import.meta.dirname, "../scripts/exact-build.mjs"), "exact", ...process.argv.slice(2)],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
