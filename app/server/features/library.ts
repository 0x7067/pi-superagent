// The Library: what the bots made, the pages a bot shows inside its message, and their grants.
// Library: s-library holds three things the bots made, newest first: a page the main bot shares by link, a page another
// bot keeps private, and a file. library.manage changes them as the Worker does and sends session.library after it.
//   GET  /test/library/<id>/<action>        200 only when the last library.manage did that to that item.
// Embedded pages: s-embed holds a turn in which Main published "Launch checklist" (p50) with embed, so its row shows
// the page, and the Library lists it as embedded; a later turn published "Release notes" (p51), which the Library holds
// only once POST /test/publish {"id": "p51"} publishes it. The checklist posts "Mark step 2 done" to its parent twice as
// it loads, with nobody's press (a test cannot press inside a sandboxed frame), and twice more on each click; the notes
// post "Approve the notes". library.grant answers the grant of a page's current snapshot over the socket, a new one
// each time, as the Worker does. A prompt.submit naming an embedded page the Library holds lands in Main's conversation marked as from
// the page, as the Worker's admitPageMessage writes it, and /test/prompt/<n>/page <id>/<text> then holds.
//   POST /test/publish {"id": "p50", "post": string, "repeat": n}  publishes the page (again): a new snapshot, which
//                                           posts `post` repeated n times from then on; every socket gets the Library.
//   GET  /api/pages/<id>                    303 to the page's grant, as src/pages-route.ts answers a signed-in open.
//   GET  /api/p/repo/<grant>/               the page, under the Worker's sandbox CSP, with no sign-in in any mode. The
//                                           fixture is not the web app's origin, so it leaves out `frame-ancestors`
//                                           unless POST /test/mode {"frameAncestors"} names one.
//                                           GET /test/received/page.<id>/<n> counts its loads; an expired grant is 404.
//   POST /test/grant-clock {"advance": ms}  moves the session's clock on, so the grants minted before run low.
import { cors, json, mode, received, send, sockets, type Feature, type Socket } from "../core.ts";

/** The Library of s-library, as the Worker lists it; library.manage changes it for the rest of the test. */
export type FixtureLibraryItem = {
  id: string;
  kind: "page" | "file";
  title: string;
  conversationId: number;
  bot: string;
  at: number;
  updatedAt: number;
  open: string;
  shared?: string;
  embed?: true;
  /** The snapshot it serves, as the Worker numbers a publish: a republish has a larger one. */
  version?: number;
};
/** s-embed's page, which Main shows inside its message. */
export const EMBEDDED_PAGE: FixtureLibraryItem = {
  id: "p50",
  kind: "page",
  title: "Launch checklist",
  conversationId: 1,
  bot: "Main",
  at: 1_700_050_000_000,
  updatedAt: 1_700_050_000_000,
  open: "/api/pages/p50",
  embed: true,
  version: 1,
};
/** s-embed's second page, which Main's later turn shows once POST /test/publish {"id": "p51"} publishes it. */
export const RELEASE_NOTES_PAGE: FixtureLibraryItem = {
  id: "p51",
  kind: "page",
  title: "Release notes",
  conversationId: 1,
  bot: "Main",
  at: 1_700_060_000_000,
  updatedAt: 1_700_060_000_000,
  open: "/api/pages/p51",
  embed: true,
  version: 1,
};
/** What each embedded page's current snapshot posts to its parent; /test/publish changes it with a new snapshot. */
const embeddedPosts = new Map<string, string>();
const firstPosts = (): void => {
  embeddedPosts.clear();
  embeddedPosts.set(EMBEDDED_PAGE.id, "Mark step 2 done");
  embeddedPosts.set(RELEASE_NOTES_PAGE.id, "Approve the notes");
};
/**
 * The grant the app frames an embedded page's snapshot from, as the Worker's library.grant answers it: each answer is a
 * new one, good for twelve hours (GRANT_TTL_MS in src/protocol.ts) on the session's clock, which POST /test/grant-clock
 * moves on.
 */
const GRANT_TTL = 12 * 60 * 60 * 1000;
let grantClock = 4_102_444_800_000 - GRANT_TTL;
let grantsIssued = 0;
const embeddedGrant = (item: FixtureLibraryItem): string => {
  grantsIssued += 1;
  return `/api/p/repo/${item.id}.${grantClock + GRANT_TTL + grantsIssued}.v${item.version ?? 0}/`;
};
/** A page itself: one button, and a script that posts its message twice as it loads and on each press. */
const embeddedHtml = (title: string, post: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  "<style>html,body{margin:0;height:100%}button{width:100%;height:100%;font:600 18px system-ui}</style>" +
  `<button id="done">${title}</button><script>const text=${JSON.stringify(post)};` +
  'const post=()=>{parent.postMessage(text,"*");parent.postMessage(text,"*")};post();' +
  'document.getElementById("done").addEventListener("click",post)</script>';
const libraryThree = (): FixtureLibraryItem[] => [
  {
    id: "p31",
    kind: "page",
    title: "Signups, last 30 days",
    conversationId: 1,
    bot: "Main",
    at: 1_700_000_000_000,
    updatedAt: 1_700_040_000_000,
    open: "/api/pages/p31",
    shared: "/api/p/repo/sharedtoken31/",
  },
  {
    id: "p24",
    kind: "page",
    title: "Vendor quotes compared",
    conversationId: 40,
    bot: "Research",
    at: 1_699_900_000_000,
    updatedAt: 1_699_950_000_000,
    open: "/api/pages/p24",
  },
  {
    id: "p12",
    kind: "file",
    title: "Reconciled transactions",
    conversationId: 1,
    bot: "Main",
    at: 1_699_800_000_000,
    updatedAt: 1_699_800_000_000,
    open: "/api/pages/p12",
  },
];
/** A scenario's Library: s-embed's holds its first embedded page before the others. */
const libraryFor = (scenario: string): FixtureLibraryItem[] =>
  scenario === "s-embed" ? [{ ...EMBEDDED_PAGE }, ...libraryThree()] : libraryThree();
/** The scenario's Library, from selectScenario on. */
export let library: FixtureLibraryItem[] = [];
let lastLibrary = "";
let libraryShares = 0;

export const pages: Feature = {
  select(scenario) {
    library = libraryFor(scenario);
    firstPosts();
    lastLibrary = "";
    libraryShares = 0;
  },
  snapshot: (socket: Socket) =>
    (socket.data.id === "s-library" ||
      socket.data.id === "s-details" ||
      socket.data.id === "s-embed") &&
    library.length > 0
      ? { library }
      : {},
  commands: {
    "library.grant"(socket, command, result) {
      // As the Worker does over the signed-in socket: the grant that frames the page's current snapshot.
      const item = library.find((each) => each.id === String(command.itemId));
      send(
        socket,
        item === undefined
          ? {
              ...result,
              ok: false,
              error: { code: "not_found", message: `The Library has no item ${command.itemId}` },
            }
          : { ...result, ok: true, grant: embeddedGrant(item) },
      );
    },
    "library.manage"(socket, command, result) {
      // As the Worker does: sharing makes a new link, stopping ends it, removing takes the row away.
      const id = String(command.itemId);
      const action = String(command.action);
      lastLibrary = `${id}/${action}`;
      const item = library.find((each) => each.id === id);
      if (item === undefined) {
        send(socket, {
          ...result,
          ok: false,
          error: { code: "invalid_command", message: `The Library has no item ${id}` },
        });
        return;
      }
      if (action === "share" && item.shared === undefined)
        item.shared = `/api/p/repo/newtoken${++libraryShares}/`;
      if (action === "unshare") delete item.shared;
      if (action === "remove") library = library.filter((each) => each.id !== id);
      send(socket, { ...result, ok: true });
      for (const each of sockets) send(each, { type: "session.library", library });
    },
  },
  open: [
    (request, { url }) => {
      const managed = /^\/test\/library\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (managed !== null && request.method === "GET") {
        const holds = lastLibrary === `${managed[1]}/${managed[2]}`;
        return json({ holds }, holds ? 200 : 409);
      }
      return undefined;
    },
    (request, { url }) => {
      // A bot publishes an embedded page, or publishes it again: a new snapshot, whose page posts `post` (`repeat` times
      // over), and the Library sent to every socket after it, as the Worker's publish_page does.
      if (url.pathname === "/test/publish" && request.method === "POST") {
        return request.json().then((body: { id?: string; post?: string; repeat?: number }) => {
          const id = body.id ?? EMBEDDED_PAGE.id;
          const held = library.find((each) => each.id === id);
          if (held !== undefined) {
            held.version = (held.version ?? 0) + 1;
            held.updatedAt += 1000;
          } else
            library.unshift({
              ...(id === RELEASE_NOTES_PAGE.id ? RELEASE_NOTES_PAGE : EMBEDDED_PAGE),
            });
          if (body.post !== undefined) embeddedPosts.set(id, body.post.repeat(body.repeat ?? 1));
          for (const each of sockets) send(each, { type: "session.library", library });
          return json({ ok: true });
        });
      }
      return undefined;
    },
    (request, { url }) => {
      // Hours pass on the session's clock: grants minted before run toward their expiry.
      if (url.pathname === "/test/grant-clock" && request.method === "POST") {
        return request.json().then((body: { advance?: number }) => {
          grantClock += body.advance ?? 0;
          return json({ ok: true });
        });
      }
      return undefined;
    },
    (request, { url }) => {
      // A published page opens by its grant alone, before any sign-in, as the Worker's PAGE_ROUTE does, until the grant
      // expires; a grant opens the page's current snapshot. The fixture is not the web app's origin, so it leaves out the
      // Worker's `frame-ancestors` unless POST /test/mode {"frameAncestors"} names one.
      const granted = /^\/api\/p\/repo\/(p\d+)\.(\d+)\.v\d+\/$/.exec(url.pathname);
      if (granted !== null && request.method === "GET") {
        const item = library.find((each) => each.id === granted[1] && each.embed === true);
        if (item === undefined || Number(granted[2]) <= grantClock)
          return json({ error: "No such page" }, 404);
        // Counted as GET /test/received/page.<id>/<n> reads it: each load of a frame, so a reload shows.
        received.set(`page.${item.id}`, (received.get(`page.${item.id}`) ?? 0) + 1);
        return new Response(embeddedHtml(item.title, embeddedPosts.get(item.id) ?? ""), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" +
              (mode.frameAncestors === "" ? "" : `; frame-ancestors ${mode.frameAncestors}`),
            "Cache-Control": "private, no-store",
          },
        });
      }
      return undefined;
    },
  ],
  api: [
    (request, { path: apiPath }) => {
      // An embedded page's signed-in open redirects to its grant, as src/pages-route.ts answers it behind the sign-in.
      const pageOpen = /^\/api\/pages\/(p\d+)$/.exec(apiPath);
      const opening =
        pageOpen === null
          ? undefined
          : library.find((each) => each.id === pageOpen[1] && each.embed === true);
      if (opening !== undefined && request.method === "GET")
        return new Response(null, {
          status: 303,
          headers: { ...cors, Location: embeddedGrant(opening) },
        });
      return undefined;
    },
  ],
};
