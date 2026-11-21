// The sandbox Worker (wrangler.sandboxes.jsonc): the Durable Objects the agent's workers run commands in. The agent
// Worker binds them by `script_name`, so its deploys never reset a sandbox.
export { LinuxSandbox } from "./sandbox/linux.ts";
export { BrowserComputer, BrowserProfile } from "./sandbox/browser.ts";
export { CodemodeSandboxDurableObject as CodemodeSandbox } from "@earendil-works/pi-codemode/cloudflare";
// The container of a Linux sandbox reaches its workspace through this entrypoint.
export { WorkspaceProxy } from "@cloudflare/computer";
// Nimbus, the default sandbox: the entrypoints its isolates call back into, and its Durable Object class, whose network
// leaves through the workspace's egress (src/sandbox/egress.ts). The class named here wins over the package's own.
export * from "@nimbus-sh/sdk/entrypoints";
export { NimbusSession } from "./sandbox/nimbus-session.ts";
export { ComputerEgress } from "./sandbox/egress.ts";

// The sandboxes answer only their Durable Object bindings; Nimbus's own assets are served from /_assets.
export default {
  fetch: (): Response => new Response(null, { status: 404 }),
};
