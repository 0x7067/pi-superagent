import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const EXACT_BUN_VERSION = "1.4.2";

export function exactBunCommand(env) {
  const installed = resolve(homedir(), `.bun-${EXACT_BUN_VERSION}/bin/bun`);
  return env.BUN || (existsSync(installed) ? installed : "bun");
}
