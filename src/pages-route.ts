import { pageHeaders, WORKSPACE_PAGE_PREFIX } from "./pages.ts";
export { grantRedirect } from "./pages.ts";
import {
  isWorkspaceId,
  REPO_SESSION_ID,
  repoSessionName,
  workspaceSessionName,
} from "./workspaces.ts";
import { instanceSessionName, isInstanceId } from "./instances.ts";
import { sessionIndex, workspaceDirectory } from "./session-index.ts";

/**
 * `/api/p/<workspace>/<capability>/<path>`: a published page's files, opened by a share token or a grant, with no
 * sign-in. Cloudflare Access must let this path through, as it does the webhooks: what a link opens is decided here.
 */
export const PAGE_ROUTE = /^\/api\/p\/([^/]+)\/([^/]+)(\/.*)?$/u;

const notFound = (): Response =>
  new Response("Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

type PageEnv = Pick<Env, "SESSIONS" | "SESSION_INDEX" | "GITHUB_REPO">;

/**
 * The session a page path's workspace names: `repo` for the served repository's, `w-<id>` for a workspace a person
 * created, or an instance's id. An instance opens only once its setup has finished, and a workspace only once it was
 * created, so a link naming either before holds no page, and opens no session.
 */
async function workspaceSession(env: PageEnv, workspace: string) {
  if (workspace === REPO_SESSION_ID)
    return env.GITHUB_REPO === ""
      ? undefined
      : env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
  if (workspace.startsWith(WORKSPACE_PAGE_PREFIX)) {
    const id = workspace.slice(WORKSPACE_PAGE_PREFIX.length);
    if (!isWorkspaceId(id) || !(await workspaceDirectory(env).hasWorkspace(id))) return undefined;
    return env.SESSIONS.getByName(workspaceSessionName(id));
  }
  if (!isInstanceId(workspace)) return undefined;
  const index = sessionIndex(env, workspace);
  const [setup, github] = await Promise.all([index.setupResult(), index.instanceGitHub()]);
  if (setup === undefined || github === undefined) return undefined;
  return env.SESSIONS.getByName(instanceSessionName(workspace));
}

export async function servePage(
  request: Request,
  env: PageEnv,
  match: RegExpExecArray,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const [, workspace = "", capability = "", rest] = match;
  // A page's relative links resolve against its directory, which needs the slash.
  if (rest === undefined) {
    const url = new URL(request.url);
    return new Response(null, {
      status: 308,
      headers: { Location: `${url.pathname}/`, "Cache-Control": "no-store" },
    });
  }
  const session = await workspaceSession(env, workspace);
  if (session === undefined) return notFound();
  const file = await session.pageFile(capability, rest.slice(1));
  if (file === undefined) return notFound();
  return new Response(request.method === "HEAD" ? null : file.bytes, {
    status: 200,
    headers: pageHeaders(file, file.kind, file.title),
  });
}
