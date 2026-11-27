// What a feature of the workspace's Session needs of the Durable Object that hosts it. The Session (src/session.ts)
// keeps the object's life — its open, alarms, sockets, views and erasure — and hands each feature module under
// src/session/ this one narrow host, so a feature's commands and methods live in the feature's own file rather than in
// the class.
import type { Conversation, ConversationId, Harness, Wake } from "@earendil-works/pi-durable";
import type { Agent } from "../chat.ts";
import type { ComputerControls } from "../computer.ts";
import type { LaptopHub } from "../laptop/hub.ts";
import type { PageStore } from "../pages.ts";
import type { ClientCommand, ServerEvent } from "../protocol.ts";
import type { SandboxProvider } from "../sandbox/port.ts";
import type { WorkspaceId } from "../workspaces.ts";

/** What a socket carries through hibernation: who it is and, once it watches one, its conversation. */
export type SessionConnectionState = {
  readonly username: string;
  /** Who the Worker verified for this connection; absent when it verified nobody. */
  readonly identity?: string;
  readonly draftPrincipal?: string;
  /** The conversation the socket watches, and whether its person is typing there. */
  readonly watching?: { readonly conversationId: number; readonly typing: boolean };
};

/** Rows read per page when the session scans its conversations. */
export const CONVERSATION_PAGE_SIZE = 100;

/** Where this session's own API is: `/api/`, or a person's workspace's. */
export const apiBase = (workspace: WorkspaceId | undefined): string =>
  workspace === undefined ? "/api/" : `/api/workspaces/${workspace}/`;

export interface SessionHost {
  /** The session's Harness, open once the object's open finished. */
  readonly harness: Harness;
  readonly agent: Agent;
  readonly storage: DurableObjectStorage;
  /** The workspace a person created; absent for a repository's. */
  readonly workspace: WorkspaceId | undefined;
  /** The repository this workspace serves through the GitHub connector; "" when it serves none. */
  readonly repo: string;
  /** The id of the Durable Object, which names the workspace's computer. */
  readonly objectId: string;
  /** The name the Durable Object was reached by. */
  readonly objectName: string | undefined;
  /** The origin a person reached this session at last; absent until one does. */
  readonly origin: string | undefined;
  /** The workspace's sandboxes, its computer among them, as this object reaches them. */
  readonly sandboxes: SandboxProvider;
  /** Recovery and reset of the workspace's computer. */
  readonly computer: ComputerControls;
  /** The person's own machines connected to this workspace. */
  readonly laptops: LaptopHub;
  /** Published pages and results, in this object's own SQLite. */
  readonly pages: PageStore;
  /** Removes a shared bot template when its chat is deleted. */
  deleteTemplate(code: string): Promise<void>;
  /** Throws once the workspace was deleted: every entry point refuses. */
  refuseErased(): void;
  /** Arms the object's one alarm for a wake. */
  arm(wake: Wake): Promise<void>;
  connection(socket: WebSocket): SessionConnectionState | null;
  send(socket: WebSocket, event: ServerEvent): void;
  /** Marks whether the socket's person is typing in the conversation it watches, and tells the others. */
  setTyping(socket: WebSocket, typing: boolean): void;
  broadcastSessionSnapshot(): Promise<void>;
  /** One quiet line in the session's main conversation, with no request in it. */
  machineLine(text: string): Promise<void>;
  /** One of the session's conversations, or undefined for any other id. */
  sessionConversation(id: ConversationId): Promise<Conversation | undefined>;
  /** One of the session's conversations; any other id is refused, as one that does not exist. */
  requireConversation(id: ConversationId): Promise<Conversation>;
  /** Keeps the session list current after a person's message, and names a new chat after it. */
  listPrompt(conversationId: ConversationId, content: string): Promise<void>;
  /** Whether a person removed the conversation in this object's life, its rows not yet gone. */
  deleting(id: ConversationId): boolean;
  /** Asks for a conversation's rows to be removed by the next open of the session. */
  queueDeletion(id: ConversationId, options?: { readonly fromApp?: true }): Promise<void>;
  /** Keeps the origin a request through the Worker named, so a link the session gives can say its full URL. */
  noteOrigin(url: string): Promise<void>;
  /** The workspace's bots: the main conversation and the chats people keep. */
  bots(): Promise<ConversationId[]>;
  /** Whether a conversation is one of this workspace's bots. */
  isBot(id: ConversationId): Promise<boolean>;
}

/** One client command's handler: it answers the socket itself, and a throw answers `command_failed`. */
export type CommandHandler<K extends ClientCommand["type"]> = (
  host: SessionHost,
  socket: WebSocket,
  command: Extract<ClientCommand, { readonly type: K }>,
) => Promise<void>;

/** A handler for every client command, so a command the protocol adds and nothing handles does not compile. */
export type CommandHandlers = { readonly [K in ClientCommand["type"]]: CommandHandler<K> };

type ResultCommand = Extract<ClientCommand, { readonly requestId: string }>;

/** A command whose success answers nothing more than that it succeeded. */
type PlainResultCommand = {
  readonly type: Exclude<
    ResultCommand["type"],
    "conversation.entries" | "session.search" | "approval.rules" | "library.grant"
  >;
  readonly requestId: string;
};

/** The command's plain success. */
export const answer = (host: SessionHost, socket: WebSocket, command: PlainResultCommand): void =>
  host.send(socket, {
    type: "command.result",
    command: command.type,
    requestId: command.requestId,
    ok: true,
  });

/** The command's refusal, with its code and the words a person reads. */
export const refuse = (
  host: SessionHost,
  socket: WebSocket,
  command: ResultCommand,
  code: string,
  message: string,
): void =>
  host.send(socket, {
    type: "command.result",
    command: command.type,
    requestId: command.requestId,
    ok: false,
    error: { code, message },
  });
