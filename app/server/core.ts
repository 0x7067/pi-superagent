// What every part of the fixture backend shares (fixture.ts says what the backend is): the mode the tests steer, the open
// sockets and one frame out, and the shape of a feature (features/*.ts), which brings its routes, its commands, its part
// of a scenario and its part of the session's snapshot.
import {
  parseServerEventEnvelope,
  type CommandResult,
  type ConversationSummary,
  type ResultCommand,
} from "../../src/protocol.ts";
import { isRecord } from "../../src/record.ts";

export const PORT = Number(process.env.PORT ?? 4801);
export const TOKEN = "pst_fixture";

// Signed in as kim unless a test says otherwise, as behind Cloudflare Access.
export const mode = {
  auth: false,
  cookie: false,
  identity: "kim",
  offline: false,
  deaf: false,
  tokens: "ok",
  sessions: "ok",
  socket: "ok",
  scenario: "s-alpha",
  resetId: "",
  served: true,
  voice: "ok",
  workspaceDelete: "ok",
  devices: "ok",
  computer: "ok",
  frameAncestors: "",
  primary: "ok",
};

export const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
};

export const json = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json", ...headers },
  });

export type Data = {
  id: string;
  workspace: string;
  username: string;
  fromEntryId: number | undefined;
  entries: Map<number, number>;
  next: number;
  connection: number;
  /** Accepted and then saying nothing, never closing: the connection the network stopped delivering on. */
  silent: boolean;
  /** Opened with the fixture's token, the iPhone's: revoking that device closes it. */
  phone: boolean;
};
export type Socket = Bun.ServerWebSocket<Data>;
export const sockets = new Set<Socket>();
/** One frame out, unless the connection went silent: what a network that stops delivering does is drop frames, never close. */
export const send = (socket: Socket, value: unknown): void => {
  if (socket.data.silent) return;
  const frame = JSON.stringify(value);
  if (isRecord(value) && value.type === "command.result") parseServerEventEnvelope(frame);
  socket.send(frame);
};

/** How many commands of each type, and some requests, were read: GET /test/received/<type>/<n> reads it. */
export const received = new Map<string, number>();

/** What a route reads besides the request: the URL, and the path inside the workspace's scope it is under, if any. */
export type RouteContext = {
  readonly url: URL;
  /** The route inside the scope: /api/workspaces/<id>/config is /api/config, as the Worker scopes it. */
  readonly path: string;
  /** The workspace whose scope the request is under, or undefined for the repository's own. */
  readonly workspace: string | undefined;
  /** Whether the request carries the fixture's token and its device was not revoked. */
  readonly bearer: boolean;
};
/** A route answers a request it knows, or gives undefined so the next route may. */
export type Route = (
  request: Request,
  context: RouteContext,
) => Response | Promise<Response> | undefined;
type CommandType = ResultCommand["type"];

export type FixtureCommand<K extends CommandType> = ResultCommand & { readonly type: K };
export type FixtureReceipt<K extends CommandType> = Pick<CommandResult, "type" | "requestId"> & {
  readonly command: K;
};
export type Command<K extends CommandType> = (
  socket: Socket,
  command: FixtureCommand<K>,
  result: FixtureReceipt<K>,
) => void;
export type CommandHandlers = { readonly [K in CommandType]?: Command<K> };

/**
 * What a feature brings. The router asks each feature's routes in turn, in the Worker's order: `open` before any
 * sign-in (the /test hooks, and what the Worker serves without one), then the sign-in, `account` (the person's own
 * routes, outside any workspace), the workspace's scope, and `api` (a workspace's routes). No two routes answer the
 * same request, so the order of the features does not matter there.
 */
export type Feature = {
  readonly open?: readonly Route[];
  readonly account?: readonly Route[];
  readonly api?: readonly Route[];
  /** The handlers of the session commands it answers, by command type. */
  readonly commands?: CommandHandlers;
  /** A scenario was chosen (at start and by POST /test/mode {"scenario"}): the feature starts it afresh. */
  readonly select?: (scenario: string) => void;
  readonly workspaceDeleted?: (workspace: string) => void;
  /** The rows it adds to the session's conversations, in the order the features are listed. */
  readonly rows?: (socket: Socket) => readonly ConversationSummary[];
  /** Other fields it adds to the session's snapshot. Conversation rows belong in `rows`. */
  readonly snapshot?: (
    socket: Socket,
  ) => Record<string, unknown> & { readonly conversations?: never };
  /** A socket opens: before the snapshot is sent, and after the snapshot and the main conversation's view. */
  readonly connecting?: (socket: Socket) => void;
  readonly connected?: (socket: Socket) => void;
};

/** Every feature, as fixture.ts lists them. */
export const features: Feature[] = [];

/** The session's snapshot as the socket's scenario holds it, put together from every feature's part. */
export const sessionOf = (
  socket: Socket,
): { readonly conversations: readonly ConversationSummary[] } => {
  const session = {
    ...(mode.resetId === "" ? {} : { resetId: mode.resetId }),
    conversations: features.flatMap((feature) => feature.rows?.(socket) ?? []),
  };
  const { conversations } = session;
  Object.assign(session, ...features.map((feature) => feature.snapshot?.(socket) ?? {}), {
    conversations,
  });
  return session;
};

/** The other connections the fixture's workspace can send changes to, including the sender. */
export function* workspaceSockets(workspace: string, scenario?: string) {
  for (const each of sockets) {
    if (each.data.workspace === workspace && (scenario === undefined || each.data.id === scenario))
      yield each;
  }
}

export function sendWorkspaceSnapshot(socket: Socket): void {
  for (const peer of workspaceSockets(socket.data.workspace, socket.data.id))
    send(peer, { type: "session.snapshot", session: sessionOf(peer) });
}

/** A bot said something: send its row with the line to the workspace's connections. */
export const sayInRow = (socket: Socket, conversationId: number, said: string): void => {
  for (const each of workspaceSockets(socket.data.workspace, socket.data.id)) {
    const { conversations } = sessionOf(each);
    const row = conversations.find(({ id }) => id === conversationId);
    if (row !== undefined)
      send(each, { type: "conversation.created", conversation: { ...row, said } });
  }
};
