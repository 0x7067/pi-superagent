import { workspaceDirectory } from "./session-index.ts";
import {
  isWorkspaceId,
  repoSessionName,
  workspaceSessionName,
  type WorkspaceSelector,
} from "./workspaces.ts";

export type WorkspaceLookupEnv = Pick<Env, "SESSIONS" | "SESSION_INDEX" | "GITHUB_REPO">;

/** Resolve an existing workspace. Each caller still checks the credential for the operation it routes. */
export async function findWorkspaceSession(env: WorkspaceLookupEnv, selector: WorkspaceSelector) {
  if (selector.kind === "repo")
    return env.GITHUB_REPO === ""
      ? undefined
      : env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));

  const { id } = selector;
  if (!isWorkspaceId(id) || !(await workspaceDirectory(env).hasWorkspace(id))) return undefined;
  return env.SESSIONS.getByName(workspaceSessionName(id));
}
