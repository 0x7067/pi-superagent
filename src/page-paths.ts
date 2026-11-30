import { REPO_SESSION_ID, type WorkspaceSelector } from "./workspaces.ts";

const workspacePrefix = "w-";

/** Public page paths carry the workspace and the capability that opens the file. */
export const PAGE_ROUTE = /^\/api\/p\/([^/]+)\/([^/]+)(\/.*)?$/u;

export function pagePath(workspace: string | undefined, capability: string): string {
  const scope = workspace === undefined ? REPO_SESSION_ID : workspacePrefix + workspace;
  return `/api/p/${scope}/${capability}/`;
}

export function pageWorkspace(scope: string): WorkspaceSelector | undefined {
  if (scope === REPO_SESSION_ID) return { kind: "repo" };
  if (scope.startsWith(workspacePrefix))
    return { kind: "workspace", id: scope.slice(workspacePrefix.length) };
  return undefined;
}

/** Whether a capability is a share token, which anyone may hold, rather than the person's grant. */
export const isShareToken = (capability: string): boolean => !capability.includes(".");
