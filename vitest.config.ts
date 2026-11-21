import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Workerd cannot read Vitest 5's host-filesystem module cache.
  // The first request of a file loads the whole Worker module graph, which takes several seconds untransformed, and
  // much longer on a loaded machine. A file that imports `cloudflare:test` loads it with its imports; a file that
  // reaches the Worker only through `cloudflare:workers` imports `src/index.ts` itself, so the load never runs inside
  // the first test that calls the Worker, against that test's timeout.
  test: {
    fsModuleCache: false,
    // Own this repository's suite even when app/.exact/checkout links to another project's tests.
    include: configDefaults.include.map((pattern) => `test/${pattern}`),
    // `--changed` (CI on a pull request) runs every test when one of these changes: no import leads to them.
    forceRerunTriggers: [
      ...configDefaults.forceRerunTriggers,
      "**/wrangler.jsonc",
      "**/pnpm-lock.yaml",
    ],
    testTimeout: 30_000,
    // Guards against flaky tests: a random order each run, no second attempts, and no state carried between tests.
    sequence: { shuffle: true },
    retry: 0,
    allowOnly: false,
    passWithNoTests: false,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Tests reach no network, and a binding that is always remote (Workers AI) would start a proxy session to the
      // deployed account, which needs a login and passes Cloudflare Access. Every binding is simulated or a stand-in.
      remoteBindings: false,
      miniflare: {
        bindings: {
          OPENCODE_API_KEY: "test-opencode-key",
          OPENROUTER_API_KEY: "test-openrouter-key",
          // The session suites exercise the chat protocol; test/auth.test.ts covers who gets in.
          AUTH: "off",
          SHARED_INSTANCES: "false",
          // wrangler.jsonc names the live deployment's repository and Access app; tests serve none unless they say so.
          GITHUB_REPO: "",
          ACCESS_TEAM_DOMAIN: "",
          ACCESS_AUD: "",
          // wrangler.jsonc names the live deployment's models, on OpenRouter. A Session configures its conversations
          // with these as it opens, so with the live ones every prompt a test sends would ask the real OpenRouter. No
          // provider serves `offline`: a turn ends at once without an answer, and a test that wants one installs a faux
          // provider of its own.
          MAIN_MODEL: "offline/offline",
          WORKER_MODEL: "offline/offline",
        },
        // Tests reach no network. Every request a Worker sends to the internet is refused at once, with a status no
        // provider or client retries, so a test that would depend on a live service fails where it asks instead of
        // waiting on the internet and on how loaded the machine is.
        outboundService: (request: Request) =>
          new Response(`Tests reach no network: ${request.method} ${request.url}`, { status: 403 }),
        // Tests give subagents an in-memory sandbox; nothing reaches the sandbox Worker. Its Durable Objects are
        // stand-ins that refuse every call, so a sandbox a test leaves behind fails at once instead of booting a real one.
        // Only the calls that end one are taken, and remembered, so a deleted workspace's test sees its computer
        // destroyed and its browser reset: they start nothing.
        durableObjects: {
          NIMBUS_SESSION: { className: "NimbusSession", scriptName: "nimbus-unavailable" },
          LINUX_SANDBOX: { className: "LinuxSandbox", scriptName: "nimbus-unavailable" },
          CODEMODE_SANDBOX: { className: "CodemodeSandbox", scriptName: "nimbus-unavailable" },
          BROWSER: { className: "BrowserComputer", scriptName: "nimbus-unavailable" },
        },
        workers: [
          {
            name: "nimbus-unavailable",
            modules: true,
            compatibilityDate: "2026-09-23",
            durableObjects: {
              NIMBUS_SESSION: "NimbusSession",
              LINUX_SANDBOX: "LinuxSandbox",
              CODEMODE_SANDBOX: "CodemodeSandbox",
              BROWSER: "BrowserComputer",
            },
            script: `
              import { DurableObject } from "cloudflare:workers";
              export class NimbusSession extends DurableObject {
                fetch() {
                  return new Response("Nimbus is not available in tests", { status: 503 });
                }
                async _rpcDestroy(options) {
                  if (await this.ctx.storage.get("unavailable")) throw new Error("Nimbus is unavailable");
                  await this.ctx.storage.put("destroyed", options?.reason ?? "");
                  return { destroyed: true };
                }
                destroyed() {
                  return this.ctx.storage.get("destroyed");
                }
                async unavailable(on) {
                  await this.ctx.storage.put("unavailable", on);
                }
              }
              export class LinuxSandbox extends DurableObject {
                fetch() {
                  return new Response("The Linux sandbox is not available in tests", { status: 503 });
                }
                async destroy(reason) {
                  if (await this.ctx.storage.get("unavailable")) throw new Error("The Linux sandbox is unavailable");
                  await this.ctx.storage.put("destroyed", [...((await this.ctx.storage.get("destroyed")) ?? []), reason]);
                }
                destroyed() {
                  return this.ctx.storage.get("destroyed");
                }
                async unavailable(on) {
                  await this.ctx.storage.put("unavailable", on);
                }
              }
              export class BrowserComputer extends DurableObject {
                run() { throw new Error("The browser is not available in tests"); }
                async reset() { await this.ctx.storage.put("reset", true); }
                wasReset() { return this.ctx.storage.get("reset"); }
              }
              export class CodemodeSandbox extends DurableObject {
                execute() { throw new Error("The remote Code Mode sandbox is not available in tests"); }
              }
              export default { fetch: () => new Response(null, { status: 404 }) };
            `,
          },
        ],
      },
    }),
  ],
});
