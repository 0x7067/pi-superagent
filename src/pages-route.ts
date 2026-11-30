import { isShareToken, pageWorkspace } from "./page-paths.ts";
import type { LibraryKind, PageFile } from "./pages.ts";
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

/**
 * Where the native apps' frame of a page sits. Exact's iOS and macOS hosts draw a sandboxed remote `iframe` in a web
 * view of its own, inside a wrapper document at `https://exact.invalid/frame/<id>/index.html`, `http:` for an `http:`
 * page (`WebArm.serve`, Exact's host/apple/webarm/WebArm.swift), and WebKit checks `frame-ancestors` against that
 * wrapper, which `'self'` does not match. Without a scheme the source takes the page's own scheme, as the wrapper does
 * (CSP 3, §6.7.2.8). No web page has this origin: `.invalid` never resolves (RFC 6761, §6.4). The sources are in
 * docs/research/native-embedding/README.md.
 */
const NATIVE_FRAME_ANCESTOR = "exact.invalid";

/**
 * The headers every served file carries. `sandbox` without `allow-same-origin` gives the page an opaque origin: it
 * reads no cookie or storage of the app's origin, and a request it makes to the app is cross-origin, which the app's
 * authorization refuses (src/auth.ts, `sameOrigin`). The link stays out of other sites' Referer, and nothing is cached,
 * so a link that stopped being shared stops working at once. Only the app frames a page, from the person's own grant,
 * on the web and in the native apps: a shared link is framed by nobody, so a page opened from it has no parent to
 * propose a message to.
 */
export function pageHeaders(
  file: Pick<PageFile, "path" | "type">,
  kind: LibraryKind,
  title: string,
  shared: boolean,
): Headers {
  const headers = new Headers({
    "Content-Type": file.type,
    "Content-Security-Policy":
      "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads; " +
      `frame-ancestors ${shared ? "'none'" : `'self' ${NATIVE_FRAME_ANCESTOR}`}`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    // The page's own scripts run from an opaque origin: a fetch of its own data file is cross-origin.
    "Access-Control-Allow-Origin": "*",
  });
  if (kind === "file" && !file.type.startsWith("text/html")) {
    const name = file.path.replace(/[^\w.\- ]/gu, "_");
    headers.set("Content-Disposition", `inline; filename="${name || title}"`);
  }
  return headers;
}

/** Answers a signed-in person's open of a Library item with the grant that shows it. */
export const grantRedirect = (location: string | undefined): Response =>
  location === undefined
    ? Response.json({ error: "No such page" }, { status: 404 })
    : new Response(null, {
        status: 303,
        headers: { Location: location, "Cache-Control": "no-store" },
      });
