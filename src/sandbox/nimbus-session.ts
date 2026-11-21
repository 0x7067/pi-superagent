import { NimbusSession as NimbusSessionBase } from "@nimbus-sh/sdk/entrypoints";
import { type EgressProps, sandboxSession } from "./egress.ts";

type Egress = ReturnType<NimbusSessionBase["egressForWorkspace"]>["egress"];

/**
 * Nimbus's session Durable Object, whose network leaves through the workspace's egress ({@link ComputerEgress}): a
 * sandbox of a workspace (its computer, a subagent's sandbox) has its requests signed by that workspace's Session on
 * the way out. A sandbox whose name names no workspace keeps the Worker's own network.
 */
export class NimbusSession extends NimbusSessionBase {
  protected override workspaceEgress(): Egress {
    const session = sandboxSession(this.ctx.id.name);
    if (session === undefined) return super.workspaceEgress();
    // `ctx.exports` is typed for the agent Worker's module (worker-configuration.d.ts); this is the sandbox Worker's.
    const exports = this.ctx.exports as unknown as {
      readonly ComputerEgress: (options: { props: EgressProps }) => Egress;
    };
    return exports.ComputerEgress({ props: { session } });
  }
}
