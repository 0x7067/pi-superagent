// The sandbox Worker (wrangler.sandboxes.jsonc): the Durable Objects the agent's workers run commands in. The agent
// Worker binds them by `script_name`, so its deploys never reset a sandbox.
import { WorkspaceProxy as ComputerWorkspaceProxy } from "@cloudflare/computer";

export { LinuxSandbox } from "./sandbox/linux.ts";

/**
 * The entrypoint through which a Linux sandbox's container reaches its workspace. It finds the workspace in
 * `env.LINUX_SANDBOX`; this Worker has no binding to its own class (one cannot name a class still expecting its
 * transfer), so the class comes from `ctx.exports`.
 */
export class WorkspaceProxy extends ComputerWorkspaceProxy {
  constructor(ctx: ExecutionContext, env: object) {
    // `wrangler types` describes the agent's exports, not this Worker's: the class is looked up, not typed.
    const namespace: unknown = Reflect.get(ctx.exports, "LinuxSandbox");
    if (namespace === undefined) throw new Error("This Worker exports no LinuxSandbox");
    super(ctx, { ...env, LINUX_SANDBOX: namespace });
  }
}
// Nimbus, the default sandbox: its Durable Object class (NimbusSession) and the entrypoints its isolates call back into.
export * from "@nimbus-sh/sdk/entrypoints";

// The sandboxes answer only their Durable Object bindings; Nimbus's own assets are served from /_assets.
export default {
  fetch: (): Response => new Response(null, { status: 404 }),
};
