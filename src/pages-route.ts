import { isShareToken, pageHeaders, WORKSPACE_PAGE_PREFIX } from "./pages.ts";
import { findWorkspaceSession, type WorkspaceLookupEnv } from "./workspace-session.ts";
import { REPO_SESSION_ID, type WorkspaceSelector } from "./workspaces.ts";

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

/** Page paths name the repository as `repo` and a personal workspace as `w-<id>`. */
function pageWorkspace(workspace: string): WorkspaceSelector | undefined {
  if (workspace === REPO_SESSION_ID) return { kind: "repo" };
  if (workspace.startsWith(WORKSPACE_PAGE_PREFIX))
    return { kind: "workspace", id: workspace.slice(WORKSPACE_PAGE_PREFIX.length) };
  return undefined;
}

export async function servePage(
  request: Request,
  env: WorkspaceLookupEnv,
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
  const selector = pageWorkspace(workspace);
  const session = selector === undefined ? undefined : await findWorkspaceSession(env, selector);
  if (session === undefined) return notFound();
  const file = await session.pageFile(capability, rest.slice(1));
  if (file === undefined) return notFound();
  return new Response(request.method === "HEAD" ? null : file.bytes, {
    status: 200,
    headers: pageHeaders(file, file.kind, file.title, isShareToken(capability)),
  });
}
