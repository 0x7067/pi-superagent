import { pageWorkspace } from "./page-paths.ts";
import { isShareToken, pageHeaders } from "./pages.ts";
import { findWorkspaceSession, type WorkspaceLookupEnv } from "./workspace-session.ts";

const notFound = (): Response =>
  new Response("Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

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
