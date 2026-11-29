import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const EXACT_BUN_VERSION = "1.4.2";

export function exactBunCommand(env, cwd) {
  if (env.BUN) return env.BUN;
  const installed = resolve(homedir(), `.bun-${EXACT_BUN_VERSION}/bin/bun`);
  const bootstrap = existsSync(installed) ? installed : "bun";
  // Use Bun's loader in the app directory, including its dotenv precedence and expansion.
  const configured = spawnSync(
    bootstrap,
    ["--eval", 'process.stdout.write(JSON.stringify(process.env.BUN ?? ""))'],
    { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  if (configured.error) throw configured.error;
  if (configured.status !== 0) throw new Error("Could not read the app's Bun configuration");
  return JSON.parse(configured.stdout) || bootstrap;
}
