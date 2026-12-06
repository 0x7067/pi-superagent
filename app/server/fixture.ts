// The fixture backend `bun exact.mjs test web` runs: the repository's one session ("repo") and its session socket speaking
// the session protocol (src/protocol.ts), no real network. The app opens only that session, so a test picks what it holds:
// the scenario names a set of entries and conversations below (s-alpha, s-chats, ...), and a socket opened after the test set
// it holds that one. The tests steer the fixture through /test/*:
//   POST /test/mode {"auth": bool, "cookie": bool, "identity": string, "offline": bool, "deaf": bool, "tokens": string,
//                    "sessions": string, "socket": string, "scenario": string, "served": bool,
//                    "workspaceDelete": string, "devices": string, "frameAncestors": string,
//                    "primary": string, "primaryRefusal": string}
//        scenario: which fixed session the repository's socket holds from the next connection on ("s-alpha" at first).
//        frameAncestors: the `frame-ancestors` an embedded page's grant is served with ("" for none, and again at each
//          scenario), for a native host, whose frame of the page is not under the web app's origin: the Worker's
//          `'self' exact.invalid` (src/pages.ts, `pageHeaders`) there proves the app still draws it.
//        served: false serves no repository: GET /api/sessions lists none and its socket answers 404.
//        primary: how /api/workspaces/<id>/primary-bot answers before opening a workspace or replacing its primary bot:
//          "ok", or "hold" (it waits until "ok" again, as a slow Worker would).
//          "refuse-write" refuses the update and can return the test-supplied primaryRefusal.
//        workspaceDelete: how DELETE /api/workspaces/<id> answers: "ok" (the workspace leaves the list) or "refused"
//          (500 with the Worker's error).
//        auth: demand a device token, as the Worker does when Cloudflare Access is absent.
//        cookie: behind Cloudflare Access: demand the cookie "CF_Authorization" on every API request and socket, and refuse a
//          bearer token or ?token= (the Worker never reads one there). The Exact web test harness serves the page from
//          another origin than this fixture, and a page's fetch sends no cookie across origins, so the page cannot carry one.
//        sessions: how GET /api/sessions answers: "ok", "redirect" (302 to the Access sign-in, as when the cookie expired)
//          or "broken" (500).
//        socket: how a session socket is taken: "ok", "flap" (accepted, then closed at once), "stall" (the handshake
//          never completes) or "silent" (accepted, then saying nothing and never closing: the connection that stops
//          delivering without closing, which the app must notice and recover from when a later one speaks again).
//        identity: the name GET /api/identity answers with, "kim" at first ("" answers 404).
//        offline: close every socket and refuse new ones until it is false.
//        deaf: ignore every command a client sends (a drop before the server read it) until it is false.
//        tokens: what POST /api/tokens answers: "ok" (a token, "pst_minted_<n>" for the nth in this test), "forbidden" (403) or "disabled" (404), as the Worker does,
//          or "broken" (500 with no JSON body). Each token minted joins the devices as `dev_minted_<n>`.
//        devices: how /api/devices answers: "ok", or "broken" (500 with the Worker's error).
//   POST /test/typing {"usernames": [...]}  another person's typing, to every open socket.
//   GET  /test/sockets/<n>                  200 only while exactly n sockets are open, else 409.
//   GET  /test/typing/<true|false>          200 only when the last presence.typing frame a client sent says so.
//   GET  /test/username/<name>              200 only when a socket was opened with ?username=<name>.
//   GET  /test/received/<type>/<n>          200 only when exactly n commands of that type were read; the type
//                                           "identity" counts the GET /api/identity requests.
//   GET  /test/credentials/<n>              200 only when exactly n API requests or sockets carried a bearer token (an
//                                           Authorization header or ?token=).
// s-undelivered is a connection the network stopped delivering on: it opens and never says anything, so the app has to
// notice that it is not live (see platform.test.contract). The shot takes it by name.
// s-long-repo serves a repository whose owner/name is 20 characters, the widest name a sidebar header must truncate:
// s-chats holds the same rows, so only the name differs.
// s-deaf keeps its socket open and reads nothing a client sends, as a half-open connection does.
// What each feature serves, and the scenarios it holds, is written at the top of its module:
//     server/features/transcripts.ts    the scenarios' conversations, POST /test/finish
//     server/features/conversations.ts  the rows, conversation.open and .entries, session.search, GET /test/opened
//     server/features/chats.ts          a person's chats and groups: conversation.create and .manage
//     server/features/messages.ts       prompt.submit, GET /test/prompt and /test/prompt-images
//     server/features/stop.ts           conversation.stop
//     server/features/fork.ts           fork.submit, GET /test/forked
//     server/features/drafts.ts         draft.save and .clear, /test/draft
//     server/features/activity.ts       live tasks and routines: schedule.*, POST /test/activity and /test/scheduled
//     server/features/approvals.ts      the approvals gate and its rules: approval.decide and .rules, GET /test/decided
//     server/features/library.ts        the Library and embedded pages: library.*, /api/pages, /api/p, /test/publish
//     server/features/voice.ts          /api/voice-notes, GET /test/voice
//     server/features/computer.ts       /api/computer, GET /test/computer
//     server/features/triggers.ts       /api/triggers
//     server/features/apps.ts           /api/apps and the Secure Forms
//     server/features/machine.ts        /api/machine
//     server/features/config.ts         /api/config and /api/spend
//     server/features/devices.ts        /api/tokens, /api/devices, POST /test/revoke-phone
//     server/features/workspaces.ts     /api/workspaces and each workspace's Main
//     server/features/many.ts           s-many's thirty bots in every state, POST /test/said {"id", "said"}
//   and what they share in server/core.ts and server/entries.ts. This file keeps the server, its sign-in and router,
//   and the session socket.
import { conversationState } from "./conversation-state.ts";
import {
  PORT,
  TOKEN,
  cors,
  features,
  json,
  mode,
  received,
  send,
  sessionOf,
  sockets,
  type CommandHandlers,
  type FixtureCommand,
  type Data,
  type RouteContext,
  type Socket,
} from "./core.ts";
import { activity } from "./features/activity.ts";
import { approvals } from "./features/approvals.ts";
import { appsFeature, endSignIn } from "./features/apps.ts";
import { chats } from "./features/chats.ts";
import { computer } from "./features/computer.ts";
import { config } from "./features/config.ts";
import { conversations } from "./features/conversations.ts";
import { devicesFeature, phoneRevoked } from "./features/devices.ts";
import { clearDrafts, draftsFeature } from "./features/drafts.ts";
import { fork } from "./features/fork.ts";
import { pages } from "./features/library.ts";
import { many } from "./features/many.ts";
import { machineFeature, setMachineRunning } from "./features/machine.ts";
import { messages } from "./features/messages.ts";
import { stop } from "./features/stop.ts";
import { transcripts, view } from "./features/transcripts.ts";
import { triggers } from "./features/triggers.ts";
import { voice } from "./features/voice.ts";
import { hasWorkspace, setPrimaryMode, workspacesFeature } from "./features/workspaces.ts";
import { workspaceReplies } from "./workspace-replies.ts";

import { decodeClientFrame } from "../../src/client-frame.ts";
import { resultCommandTypes, type ResultCommand } from "../../src/protocol.ts";

// The session's conversations list the scenario's rows before the chats a person started.
features.push(
  conversations,
  chats,
  transcripts,
  messages,
  stop,
  fork,
  draftsFeature,
  activity,
  approvals,
  pages,
  voice,
  computer,
  triggers,
  appsFeature,
  machineFeature,
  config,
  devicesFeature,
  workspacesFeature,
  workspaceReplies,
  many,
);
/** Each command's handler, by its type. */
const commands: CommandHandlers = {};
for (const feature of features) {
  if (feature.commands === undefined) continue;
  for (const command of Object.keys(feature.commands)) {
    if (Object.hasOwn(commands, command)) throw new Error(`Duplicate fixture command: ${command}`);
  }
  Object.assign(commands, feature.commands);
}
for (const command of resultCommandTypes()) {
  if (!Object.hasOwn(commands, command)) throw new Error(`Missing fixture command: ${command}`);
}

/** The title the agent gave the repository's session after the work it is for, as `/api/sessions` lists it. */
const SESSION_TITLE = "Fix the deploy's rollback";
/** The repository `s-long-repo` serves: a 20-character `owner/name`, long enough to fill a 300-point sidebar's header. */
const LONG_REPO = "0x7067/pi-superagent";

let lastTyping: boolean | undefined;
const usernames = new Set<string>();
let credentials = 0;

function selectScenario(scenario: string) {
  // s-undelivered is a phone whose network stopped delivering: the connection opens and never says anything, which no
  // test can reach from a scenario alone, and the shot names it (scripts/app-shot.mjs takes a scenario, not a mode).
  if (scenario === "s-undelivered") mode.socket = "silent";
  // A scenario whose socket reads nothing a client sends: the other half of the same silence, which is what a
  // half-open connection gives a person who presses Send.
  mode.deaf = scenario === "s-deaf";
  mode.scenario = scenario;
  mode.frameAncestors = "";
  for (const feature of features) feature.select?.(scenario);
}
selectScenario(process.env.SUPERAGENT_FIXTURE_SCENARIO ?? mode.scenario);

const connect = (socket: Socket): void => {
  for (const feature of features) feature.connecting?.(socket);
  send(socket, { type: "session.snapshot", session: sessionOf(socket) });
  send(socket, { type: "conversation.view", conversationId: 1, view: view(socket, 1) });
  for (const feature of features) feature.connected?.(socket);
};

function dispatch<K extends ResultCommand["type"]>(socket: Socket, command: FixtureCommand<K>) {
  commands[command.type]?.(socket, command, {
    type: "command.result",
    command: command.type,
    requestId: command.requestId,
  });
}

const handle = (socket: Socket, raw: unknown): void => {
  const frame = decodeClientFrame(raw);
  if ("event" in frame) {
    send(socket, frame.event);
    socket.close(frame.close.code, frame.close.reason);
    return;
  }
  const { command } = frame;
  if (command.type === "presence.typing") {
    lastTyping = command.typing;
    return;
  }
  if (mode.deaf) return;
  received.set(command.type, (received.get(command.type) ?? 0) + 1);
  if ("requestId" in command) dispatch(socket, command);
};

/** The answer the first of the features' routes of a phase gives to the request, if one does. */
const routed = (
  phase: "open" | "account" | "api",
  request: Request,
  context: RouteContext,
): Response | Promise<Response> | undefined => {
  for (const feature of features)
    for (const route of feature[phase] ?? []) {
      const answer = route(request, context);
      if (answer !== undefined) return answer;
    }
  return undefined;
};

const server = Bun.serve<Data>({
  hostname: "127.0.0.1",
  port: PORT,
  // A held answer (`primary: "hold"`) stays held until a test releases it: Bun's default 10 s idle timeout would
  // drop it on a slow runner and end the hold the test is about.
  idleTimeout: 0,
  fetch(request, srv) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const media = {
      "/qa/chart.png": "photo.png",
      "/qa/demo.mp4": "reply-demo.mp4",
      "/qa/notes.mp3": "reply-notes.mp3",
      "/qa/report.pdf": "reply-report.pdf",
    }[url.pathname];
    if (request.method === "GET" && media !== undefined) {
      return new Response(Bun.file(new URL(`../fixtures/${media}`, import.meta.url)), {
        headers: cors,
      });
    }
    if (url.pathname === "/test/mode" && request.method === "POST") {
      return request
        .json()
        .then(
          (body: {
            auth?: boolean;
            cookie?: boolean;
            sessions?: string;
            socket?: string;
            identity?: string;
            offline?: boolean;
            deaf?: boolean;
            tokens?: string;
            scenario?: string;
            resetId?: string;
            served?: boolean;
            voice?: string;
            machine?: string;
            computer?: string;
            signIn?: string;
            signInWorkspace?: string;
            workspaceDelete?: string;
            devices?: string;
            frameAncestors?: string;
            primary?: string;
            primaryRefusal?: string;
          }) => {
            if (body.primary !== undefined) setPrimaryMode(body.primary, body.primaryRefusal);
            if (body.devices !== undefined) mode.devices = body.devices;
            if (body.voice !== undefined) mode.voice = body.voice;
            if (body.workspaceDelete !== undefined) mode.workspaceDelete = body.workspaceDelete;
            if (body.cookie !== undefined) mode.cookie = body.cookie;
            if (body.sessions !== undefined) mode.sessions = body.sessions;
            if (body.socket !== undefined) mode.socket = body.socket;
            if (body.deaf !== undefined) mode.deaf = body.deaf;
            if (body.tokens !== undefined) mode.tokens = body.tokens;
            if (body.scenario !== undefined) selectScenario(body.scenario);
            if (body.computer === "ok" || body.computer === "asleep") mode.computer = body.computer;
            // The computer's action under way ends, or starts, as another person's would.
            if (body.machine === "" || body.machine === "recover" || body.machine === "reset")
              setMachineRunning(body.machine);
            if (body.resetId !== undefined) {
              mode.resetId = body.resetId;
              clearDrafts();
            }
            // The provider's page answers the sign-in it holds.
            if (body.signIn === "finish" || body.signIn === "refuse")
              endSignIn(body.signIn, body.signInWorkspace);
            if (body.served !== undefined) mode.served = body.served;
            if (body.frameAncestors !== undefined) mode.frameAncestors = body.frameAncestors;
            if (body.auth !== undefined) mode.auth = body.auth;
            if (body.identity !== undefined) mode.identity = body.identity;
            if (body.offline !== undefined) mode.offline = body.offline;
            if (mode.offline) for (const socket of sockets) socket.close(1001, "going away");
            if (body.socket === "terminal")
              for (const socket of sockets) socket.close(1002, "fixture terminal close");
            return json({ ok: true });
          },
        );
    }
    if (url.pathname === "/test/typing" && request.method === "POST") {
      return request.json().then((body: { usernames: string[] }) => {
        for (const socket of sockets)
          send(socket, { type: "presence.typing", conversationId: 1, usernames: body.usernames });
        return json({ ok: true });
      });
    }
    const count = /^\/test\/received\/([^/]+)\/(\d+)$/.exec(url.pathname);
    if (count !== null && request.method === "GET") {
      const holds = (received.get(count[1]!) ?? 0) === Number(count[2]);
      return json({ holds }, holds ? 200 : 409);
    }
    const credentialed = /^\/test\/credentials\/(\d+)$/.exec(url.pathname);
    if (credentialed !== null && request.method === "GET") {
      const holds = credentials === Number(credentialed[1]);
      return json({ holds }, holds ? 200 : 409);
    }
    const check = /^\/test\/(sockets|typing|username)\/(.+)$/.exec(url.pathname);
    if (check !== null && request.method === "GET") {
      const [, what, value] = check;
      const holds =
        what === "sockets"
          ? sockets.size === Number(value)
          : what === "typing"
            ? String(lastTyping) === value
            : usernames.has(decodeURIComponent(value!));
      return json({ holds }, holds ? 200 : 409);
    }
    const open = routed("open", request, {
      url,
      path: url.pathname,
      workspace: undefined,
      bearer: false,
    });
    if (open !== undefined) return open;
    const presentedToken =
      request.headers.get("authorization") === `Bearer ${TOKEN}` ||
      url.searchParams.get("token") === TOKEN;
    const bearer = presentedToken && !phoneRevoked;
    const carried = request.headers.has("authorization") || url.searchParams.has("token");
    if (url.pathname.startsWith("/api/") && carried) credentials += 1;
    const signedIn = (request.headers.get("cookie") ?? "").includes("CF_Authorization=");
    if (url.pathname.startsWith("/api/") && mode.cookie && (!signedIn || carried))
      return json({ error: "unauthorized" }, 401);
    if (url.pathname.startsWith("/api/") && mode.auth && !bearer)
      return json({ error: "unauthorized" }, 401);
    const account = routed("account", request, {
      url,
      path: url.pathname,
      workspace: undefined,
      bearer,
    });
    if (account !== undefined) return account;
    const space = /^\/api\/workspaces\/([^/]+)(\/.*)$/u.exec(url.pathname);
    if (space !== null && !hasWorkspace(space[1]!)) return json({ error: "Not found" }, 404);
    const apiPath = space === null ? url.pathname : "/api" + space[2];
    const api = routed("api", request, { url, path: apiPath, workspace: space?.[1], bearer });
    if (api !== undefined) return api;
    if (apiPath === "/api/identity") {
      received.set("identity", (received.get("identity") ?? 0) + 1);
      return mode.identity === ""
        ? json({ error: "No signed-in identity" }, 404)
        : json({ username: mode.identity });
    }
    if (apiPath === "/api/sessions") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
      if (mode.sessions === "redirect")
        return new Response(null, {
          status: 302,
          headers: { ...cors, location: "/cdn-cgi/access/login" },
        });
      if (mode.sessions === "broken") return json({ error: "broken" }, 500);
      return json({
        sessions: mode.served
          ? [
              {
                id: "repo",
                // What the agent named the session after the work it is for, and the repository it serves.
                title: SESSION_TITLE,
                repo: mode.scenario === "s-long-repo" ? LONG_REPO : "acme/web",
                activeAt: 2000,
                url: "/repo/chat/1",
              },
            ]
          : [],
      });
    }
    const match = /^\/api\/sessions\/([^/]+)$/.exec(apiPath);
    if (match !== null) {
      if (mode.offline) return json({ error: "offline" }, 503);
      if (mode.socket === "stall") return new Promise<Response>(() => {});
      // Only the repository's session exists, and only while a repository is served.
      // A workspace the person made opens as well, served or not: it serves no repository.
      if (match[1] !== "repo" || (!mode.served && space === null))
        return json({ error: "No such session" }, 404);
      const username = url.searchParams.get("username") ?? "";
      const workspace = space?.[1] ?? "";
      const session = conversationState(workspace);
      const connection = ++session.connections;
      if (
        srv.upgrade(request, {
          data: {
            id: mode.scenario,
            workspace,
            username,
            fromEntryId: Number(url.searchParams.get("fromEntryId")) || undefined,
            entries: new Map(),
            next: 0,
            connection,
            silent: mode.socket === "silent",
            phone: presentedToken,
          },
        })
      )
        return undefined;
      return json({ error: "WebSocket upgrade required" }, 426);
    }
    return json({ error: "not found" }, 404);
  },
  websocket: {
    open(socket) {
      if (mode.socket === "flap") {
        socket.close(1001, "going away");
        return;
      }
      sockets.add(socket);
      usernames.add(socket.data.username);
      // A silent connection is open and says nothing, as one whose network stopped delivering is: the app's own
      // handshake gives up on it and its own retry opens another, which speaks once the socket is "ok" again.
      if (socket.data.silent) return;
      connect(socket);
    },
    message(socket, raw) {
      if (socket.data.silent) return;
      handle(socket, raw);
    },
    close(socket) {
      sockets.delete(socket);
    },
  },
});
console.log("fixture backend on", server.port);
