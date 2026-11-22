// The hosted verification Worker is permanent staging. Local `pnpm dev` still uses env.verify without Access.
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";

const hostname = "pi-superagent-verify.pedroguimaraes.workers.dev";
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "84ae5df2f38a0c49e03729133b1ba2aa";
const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: account };
const args = process.argv.slice(2);
if (args.length > 1 || (args[0] !== undefined && args[0] !== "--dry-run"))
  throw new Error("Usage: node scripts/deploy-verify.mjs [--dry-run]");
execFileSync(process.execPath, ["scripts/assert-deploy-target.mjs", "pi-superagent-verify"], {
  stdio: "inherit",
});

const response = JSON.parse(
  execFileSync(
    "cf",
    [
      "-q",
      "--profile",
      "ravn",
      "zero-trust",
      "access",
      "applications",
      "list",
      "--per-page",
      "100",
    ],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ),
);
const applications = response.result ?? response;
if (!Array.isArray(applications))
  throw new Error("Could not read staging’s Cloudflare Access applications");
const application = applications.find(({ domain }) => domain === hostname);
if (
  typeof application?.aud !== "string" ||
  !application.policies?.some(
    ({ decision, include }) =>
      decision === "allow" &&
      include?.some(({ email_domain }) => email_domain?.domain === "ravn.co"),
  )
) {
  throw new Error("Staging requires its existing Ravn Access application.");
}
if (process.env.AGENT_URL !== undefined && new URL(process.env.AGENT_URL).hostname !== hostname)
  throw new Error("The staging web build must use its own hostname.");

const tag = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
const result = spawnSync(
  resolve("node_modules/.bin/wrangler"),
  [
    "deploy",
    "--name",
    "pi-superagent-verify",
    "--tag",
    tag,
    "--var",
    "ACCESS_TEAM_DOMAIN:pedroguimaraes.cloudflareaccess.com",
    "--var",
    `ACCESS_AUD:${application.aud}`,
    "--var",
    "GITHUB_REPO:",
    // Staging's /api/hooks is behind its Access application, so no provider can read its client ID metadata document:
    // its sign-ins register by DCR until the owner adds the bypass production has (README, "Cloudflare Access").
    "--var",
    "OAUTH_CLIENT_DOCUMENT:off",
    // VERIFY_MODEL runs staging on another model, such as the scripted `faux/reply` (src/faux-model.ts).
    ...(process.env.VERIFY_MODEL === undefined
      ? []
      : [
          "--var",
          `MAIN_MODEL:${process.env.VERIFY_MODEL}`,
          "--var",
          `WORKER_MODEL:${process.env.VERIFY_MODEL}`,
        ]),
    ...args,
  ],
  { env, stdio: "inherit" },
);
if (result.error !== undefined) throw result.error;
process.exitCode = result.status ?? 1;
