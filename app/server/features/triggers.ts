// The workspace's webhook routines.
//   GET  /api/triggers, DELETE /api/triggers/<id>   the workspace's webhook routines (src/trigger-routes.ts).
import { triggerPath } from "../../../src/trigger-path.ts";
import { json, mode, type Feature } from "../core.ts";
import { workspaceReplyFor } from "../workspace-replies.ts";

const triggersReply = workspaceReplyFor("triggers");

const detailsHookId = "40-0a1b2c3d4e5f60718293a4b5c6d7e8f9";

/** The webhook routines of s-details, as the Worker lists them; a DELETE takes one away for the rest of the test. */
const hooksDetails = (workspace: string) => [
  {
    id: detailsHookId,
    conversationId: 40,
    instruction: "Triage the new Sentry issue",
    createdAt: 1_700_000_000_000,
    by: "kim",
    url: `https://agent.example${triggerPath(detailsHookId, workspace === "" ? undefined : { workspace })}`,
  },
];
const triggersByWorkspace = new Map<string, ReturnType<typeof hooksDetails>>();

function hooksIn(workspace: string): ReturnType<typeof hooksDetails> {
  let hooks = triggersByWorkspace.get(workspace);
  if (hooks === undefined) {
    hooks = mode.scenario === "s-details" ? hooksDetails(workspace) : [];
    triggersByWorkspace.set(workspace, hooks);
  }
  return hooks;
}

export const triggers: Feature = {
  select() {
    triggersByWorkspace.clear();
  },
  workspaceDeleted(workspace) {
    triggersByWorkspace.delete(workspace);
  },
  api: [
    (request, { path: apiPath, workspace = "" }) => {
      if (apiPath === "/api/triggers" && request.method === "GET")
        return triggersReply(workspace, "GET", json({ triggers: hooksIn(workspace) }));
      const hookPath = /^\/api\/triggers\/([^/]+)$/u.exec(apiPath);
      if (hookPath === null || request.method !== "DELETE") return undefined;
      const hooks = hooksIn(workspace);
      const id = decodeURIComponent(hookPath[1]!);
      const at = hooks.findIndex((hook) => hook.id === id);
      if (at === -1) return json({ error: "No such trigger" }, 404);
      hooks.splice(at, 1);
      return json({ deleted: true });
    },
  ],
};
