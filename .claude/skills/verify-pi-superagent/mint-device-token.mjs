// Mints a device token on the running local Worker (`pnpm dev`, env.verify) as `POST /api/tokens` does for an Access
// sign-in: `issuePersonToken` (src/auth.ts) records the token's id in the Worker's device directory, then signs it with
// `PERSON_TOKEN_SECRET`. The local Worker has no Access, so that route refuses every caller; this script reaches the
// running Worker's SessionIndex through Miniflare's dev registry instead, as the agent reaches the sandbox Worker.
//
// From the repository root, with `pnpm dev` running:
//   node .claude/skills/verify-pi-superagent/mint-device-token.mjs [email] [label]
// It prints the token alone. The email defaults to ada@example.com, the label to "verify".
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { getPlatformProxy } from "wrangler";
import { issuePersonToken } from "../../../src/auth.ts";

const [email = "ada@example.com", label = "verify"] = process.argv.slice(2);
const root = resolve(import.meta.dirname, "../../..");
const secret =
  process.env.PERSON_TOKEN_SECRET ||
  parseEnv(readFileSync(join(root, ".dev.vars"), "utf8")).PERSON_TOKEN_SECRET;
if (!secret) throw new Error("PERSON_TOKEN_SECRET is in neither the environment nor .dev.vars");

// `pnpm dev` (the Vite plugin) registers its Workers in Miniflare's default dev registry, while `getPlatformProxy`
// looks in Wrangler's older one unless told otherwise: point it at the one the running Worker is in.
const miniflare = createRequire(createRequire(import.meta.url).resolve("wrangler"))("miniflare");
process.env.WRANGLER_REGISTRY_PATH ??= miniflare.getDefaultDevRegistryPath();

// A config of its own that binds only the local Worker's SessionIndex, by the name `pnpm dev` registers it under.
const dir = mkdtempSync(join(tmpdir(), "mint-device-token-"));
const configPath = join(dir, "wrangler.json");
writeFileSync(
  configPath,
  JSON.stringify({
    name: "mint-device-token",
    compatibility_date: "2025-09-01",
    durable_objects: {
      bindings: [
        { name: "SESSION_INDEX", class_name: "SessionIndex", script_name: "pi-superagent-verify" },
      ],
    },
  }),
);
const { env, dispose } = await getPlatformProxy({ configPath, persist: false });
try {
  const issued = await issuePersonToken(
    { PERSON_TOKEN_SECRET: secret, SESSION_INDEX: env.SESSION_INDEX },
    email,
    Math.floor(Date.now() / 1000),
    label,
  );
  console.log(issued.token);
} catch (error) {
  throw new Error(
    "Could not record the device in the local Worker's directory: is `pnpm dev` running from this checkout?",
    { cause: error },
  );
} finally {
  await dispose();
  rmSync(dir, { recursive: true, force: true });
}
