import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Conversation,
  ConversationId,
  ConversationView,
  EntryId,
  WatchHandle,
} from "@earendil-works/pi-durable";
import { decodeClientFrame } from "../client-frame.ts";
import type { ClientCommand, ServerEvent } from "../protocol.ts";
import { KeyedSerialQueue } from "../serial.ts";
import { reportError } from "../worker-log.ts";
import type { SessionConnectionState } from "./host.ts";

type LegacyPartyServerAttachment = {
  readonly __user?: unknown;
};

const isConversationId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * The connection state an attachment holds, or null. An attachment written before `watching` existed keeps the
 * conversation and typing flag at its top level, and typing counts only with a conversation.
 */
const parseConnectionState = (value: unknown): SessionConnectionState | null => {
  if (typeof value !== "object" || value === null) return null;
  const state = value as Record<string, unknown>;
  if (typeof state.username !== "string") return null;
  if (state.identity !== undefined && typeof state.identity !== "string") return null;
  if (state.draftPrincipal !== undefined && typeof state.draftPrincipal !== "string") return null;
  const base = {
    username: state.username,
    ...(state.recoverDrafts === true ? { recoverDrafts: true as const } : {}),
    ...(state.identity === undefined ? {} : { identity: state.identity }),
    ...(state.draftPrincipal === undefined ? {} : { draftPrincipal: state.draftPrincipal }),
  };
  const watching = state.watching;
  if (watching !== undefined) {
    if (typeof watching !== "object" || watching === null) return null;
    const { conversationId, typing } = watching as Record<string, unknown>;
    if (!isConversationId(conversationId) || typeof typing !== "boolean") return null;
    return { ...base, watching: { conversationId, typing } };
  }
  if (state.conversationId === undefined) return base;
  if (!isConversationId(state.conversationId)) return null;
  return {
    ...base,
    watching: { conversationId: state.conversationId, typing: state.typing === true },
  };
};

export const connectionState = (socket: WebSocket): SessionConnectionState | null => {
  const attachment: unknown = socket.deserializeAttachment();
  const state = parseConnectionState(attachment);
  if (state !== null) return state;
  // Hibernated sockets can survive a deployment from the former PartyServer implementation.
  if (typeof attachment !== "object" || attachment === null || !("__user" in attachment)) {
    return null;
  }
  return parseConnectionState((attachment as LegacyPartyServerAttachment).__user);
};

export const setConnectionState = (socket: WebSocket, state: SessionConnectionState): void => {
  socket.serializeAttachment(state);
};

const isReservedCloseCode = (code: number): boolean =>
  code === 1005 || code === 1006 || code === 1015;

export const reciprocateClose = (socket: WebSocket, code: number, reason: string): void => {
  if (isReservedCloseCode(code)) return;
  try {
    socket.close(code, reason);
  } catch {
    // The socket is already closed or the peer is no longer reachable.
  }
};

type SocketHost = {
  readonly getWebSockets: () => readonly WebSocket[];
  readonly isLaptop: (socket: WebSocket) => boolean;
  readonly findConversation: (id: ConversationId) => Promise<Conversation | undefined>;
  readonly requireConversation: (id: ConversationId) => Promise<Conversation>;
  readonly dispatch: (socket: WebSocket, command: ClientCommand) => Promise<void>;
  readonly unsent?: (socket: WebSocket, id: ConversationId) => Promise<void>;
  readonly onIdle: () => Promise<void>;
};

/** Owns app socket commands, presence, and the transcript watches held by the current Worker instance. */
export class SessionSockets {
  readonly #views = new Map<WebSocket, WatchHandle<ConversationView>>();
  readonly #operations = new KeyedSerialQueue<WebSocket>();

  readonly #options: SocketHost;

  constructor(options: SocketHost) {
    this.#options = options;
  }

  get busy(): boolean {
    return this.#operations.busy;
  }

  async #run(socket: WebSocket, operation: () => Promise<void>): Promise<void> {
    try {
      await this.#operations.run(socket, operation);
    } finally {
      if (!this.busy) await this.#options.onIdle();
    }
  }

  async receive(socket: WebSocket, message: unknown): Promise<void> {
    try {
      await this.#run(socket, () => this.#processMessage(socket, message));
    } catch (error) {
      reportError("Session WebSocket message failed", error);
    }
  }

  async closed(socket: WebSocket, code: number, reason: string): Promise<void> {
    try {
      await this.#run(socket, () => this.#disconnect(socket));
    } catch (error) {
      reportError("Session WebSocket close failed", error);
    } finally {
      reciprocateClose(socket, code, reason);
    }
  }

  async failed(socket: WebSocket, error: unknown): Promise<void> {
    try {
      await this.#run(socket, async () => {
        reportError("Session WebSocket failed", error);
        await this.#disconnect(socket);
      });
    } catch (handlerError) {
      reportError("Session WebSocket error cleanup failed", handlerError);
    }
  }

  async #disconnect(socket: WebSocket): Promise<void> {
    this.setTyping(socket, false);
    await this.#stopView(socket);
  }

  async stop(): Promise<void> {
    for (const view of this.#views.values()) await view.stop();
    this.#views.clear();
  }

  hasConnections(): boolean {
    return this.#connections().length > 0;
  }

  async #processMessage(socket: WebSocket, message: unknown): Promise<void> {
    const frame = decodeClientFrame(message);
    if ("event" in frame) {
      this.send(socket, frame.event);
      socket.close(frame.close.code, frame.close.reason);
      return;
    }
    const { command } = frame;
    try {
      await this.#options.dispatch(socket, command);
    } catch (error) {
      reportError("Session command failed", error, { command: command.type });
      if (command.type === "presence.typing" || command.type === "client.report") return;
      this.send(socket, {
        type: "command.result",
        command: command.type,
        requestId: command.requestId,
        ok: false,
        error: {
          code: "command_failed",
          message: error instanceof Error ? error.message : "Command failed",
        },
      });
    }
  }

  async watch(
    socket: WebSocket,
    conversationId: ConversationId,
    {
      typing = false,
      from,
    }: { readonly typing?: boolean; readonly from?: EntryId | undefined } = {},
  ): Promise<void> {
    this.setTyping(socket, false);
    await this.#stopView(socket);
    const { watching: _watching, ...person } = connectionState(socket) ?? { username: "Guest" };
    setConnectionState(socket, person);
    const conversation = await this.#options.requireConversation(conversationId);
    // A window over the transcript and the conversation's built-in documents: the run, the streamed answer, tool
    // progress, the queue, the agent, and usage. The client pages older entries with `conversation.entries`.
    const view = await conversation.watch(
      BACKGROUND_CONTEXT,
      from === undefined ? undefined : { from },
    );
    this.#views.set(socket, view);
    setConnectionState(socket, {
      ...person,
      watching: { conversationId, typing },
    });
    this.send(socket, { type: "conversation.view", conversationId, view: view.value });
    view.start(async (call) => {
      if (this.#views.get(socket) !== view || call.kind !== "value") return;
      this.send(socket, { type: "conversation.ops", conversationId, ops: call.ops });
    });
    void view.closed.finally(() => {
      if (this.#views.get(socket) === view) this.#views.delete(socket);
    });
    this.#broadcastTyping(conversationId);
    await this.#options.unsent?.(socket, conversationId);
  }

  async refreshReturns(id: ConversationId) {
    for (const socket of this.#connections())
      if (connectionState(socket)?.watching?.conversationId === id)
        await this.#options.unsent?.(socket, id);
  }

  async #stopView(socket: WebSocket): Promise<void> {
    const view = this.#views.get(socket);
    if (view === undefined) return;
    this.#views.delete(socket);
    await view.stop();
  }

  async restore(): Promise<void> {
    for (const socket of this.#connections()) {
      const watching = connectionState(socket)?.watching;
      if (watching === undefined) continue;
      const conversationId = watching.conversationId as ConversationId;
      // A tab left on a chat an older version made, which the session no longer holds: that socket alone closes, as
      // on a restart, so the tab reconnects to what the session lists, and the session starts for everyone else.
      if ((await this.#options.findConversation(conversationId)) === undefined) {
        socket.close(1012, "The conversation is no longer part of this session");
        continue;
      }
      await this.watch(socket, conversationId, { typing: watching.typing });
    }
  }

  /** The apps' open sockets: a connected machine's is not one, and hears none of their events. */
  #connections(): WebSocket[] {
    return this.#options
      .getWebSockets()
      .filter(
        (socket) =>
          socket.readyState === WebSocket.READY_STATE_OPEN && !this.#options.isLaptop(socket),
      );
  }

  broadcast(event: ServerEvent): void {
    const message = JSON.stringify(event);
    for (const socket of this.#connections()) this.#sendMessage(socket, message);
  }

  send(socket: WebSocket, event: ServerEvent): void {
    this.#sendMessage(socket, JSON.stringify(event));
  }

  #sendMessage(socket: WebSocket, message: string): void {
    if (socket.readyState !== WebSocket.READY_STATE_OPEN) return;
    try {
      socket.send(message);
    } catch {
      try {
        socket.close(1011, "Unexpected send error");
      } catch {
        // The socket may already have closed after the ready-state check.
      }
    }
  }

  setTyping(socket: WebSocket, typing: boolean): void {
    const state = connectionState(socket);
    const watching = state?.watching;
    if (state === null || watching === undefined || watching.typing === typing) return;
    // A closed socket keeps its attachment; it leaves the typers by leaving the open connections.
    if (socket.readyState === WebSocket.READY_STATE_OPEN) {
      setConnectionState(socket, { ...state, watching: { ...watching, typing } });
    }
    this.#broadcastTyping(watching.conversationId as ConversationId);
  }

  #broadcastTyping(conversationId: ConversationId): void {
    const connections = this.#connections().filter(
      (connection) => connectionState(connection)?.watching?.conversationId === conversationId,
    );
    const typers = connections.filter(
      (connection) => connectionState(connection)?.watching?.typing === true,
    );
    for (const receiver of connections) {
      const usernames = [
        ...new Set(
          typers
            .filter((connection) => connection !== receiver)
            .map((connection) => connectionState(connection)?.username)
            .filter((username): username is string => username !== undefined),
        ),
      ].sort((left, right) => left.localeCompare(right));
      this.send(receiver, { type: "presence.typing", conversationId, usernames });
    }
  }
}
