import type {
  SandboxEntry,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxPort,
  SandboxRunState,
  SandboxStat,
} from "../sandbox/port.ts";
import {
  LAPTOP_PROTOCOL,
  LAPTOP_TAG,
  type LaptopCall,
  type LaptopMachine,
  MAX_FILE_BYTES,
  OFFLINE_AFTER_MS,
  parseLaptopFrame,
} from "./protocol.ts";

/** What a machine's socket carries across the Session's hibernation: whose it is, and what it said of itself. */
type LaptopAttachment = {
  readonly laptop: { readonly person: string; readonly machine?: LaptopMachine };
};

/** How long a file operation may take before the workspace stops waiting for the machine. */
const CALL_MS = 60_000;
/** How long a command without a deadline of its own may run attached before the workspace stops waiting. */
const COMMAND_MS = 30 * 60_000;
/** How long past its own deadline a command's answer may come. */
const GRACE_MS = 30_000;

/** A machine that is not connected now: its name, for the line the bot gets. */
export class LaptopOffline extends Error {
  readonly machine: string;
  constructor(machine: string) {
    super(`${machine} is offline`);
    this.machine = machine;
  }
}

const attachmentOf = (socket: WebSocket): LaptopAttachment["laptop"] | undefined => {
  const value: unknown = socket.deserializeAttachment();
  return typeof value === "object" && value !== null && "laptop" in value
    ? (value as LaptopAttachment).laptop
    : undefined;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

/** The connected machines a bot may use, as the Session's tools and Settings read them. */
export interface Laptops {
  /** The machines connected now, by name. */
  machines(): readonly LaptopMachine[];
  /** The machine named `name` as a sandbox the coding tools run on; undefined when none by that name is connected. */
  port(name: string): SandboxPort | undefined;
}

/**
 * The person's own machines connected to this workspace (ADR 0003): each one a socket it opened to the Session with a
 * device token, which the Session keeps through hibernation. The workspace asks over it and the machine answers; a call
 * waits only while the machine is connected, and one made while it is not fails at once.
 */
export class LaptopHub implements Laptops {
  readonly #ctx: DurableObjectState;
  readonly #changed: () => void;
  readonly #pending = new Map<
    string,
    {
      readonly socket: WebSocket;
      readonly settle: (result: { ok: true; value: unknown } | { ok: false; error: Error }) => void;
    }
  >();
  #next = 0;

  constructor(ctx: DurableObjectState, changed: () => void = () => {}) {
    this.#ctx = ctx;
    this.#changed = changed;
  }

  /** Whether `socket` is a machine's rather than an app's. */
  owns(socket: WebSocket): boolean {
    return this.#ctx.getTags(socket).includes(LAPTOP_TAG);
  }

  /** Takes a machine's socket: it counts once it says hello. */
  accept(socket: WebSocket, tags: readonly string[], person: string): void {
    this.#ctx.acceptWebSocket(socket, [LAPTOP_TAG, ...tags]);
    socket.serializeAttachment({ laptop: { person } } satisfies LaptopAttachment);
  }

  message(socket: WebSocket, message: string | ArrayBuffer): void {
    const frame = typeof message === "string" ? parseLaptopFrame(message) : undefined;
    if (frame === undefined) {
      socket.close(1002, "Not a laptop connector frame");
      return;
    }
    if (frame.type === "result") {
      const pending = this.#pending.get(frame.id);
      if (pending === undefined || pending.socket !== socket) return;
      this.#pending.delete(frame.id);
      pending.settle(
        frame.ok ? { ok: true, value: frame.value } : { ok: false, error: new Error(frame.error) },
      );
      return;
    }
    const attachment = attachmentOf(socket);
    if (attachment === undefined) return;
    if (frame.version !== LAPTOP_PROTOCOL) {
      socket.close(
        1008,
        `This workspace speaks laptop protocol ${LAPTOP_PROTOCOL}, the connector ${frame.version}: update the connector`,
      );
      return;
    }
    const { type: _type, version: _version, ...hello } = frame;
    // The newest socket of a name is the machine: one it left behind, as on a network change, stops counting. A
    // connector that still holds that socket is another one of the same name, which would dial again and take the name
    // back after a plain close: it is refused instead, and says why.
    for (const other of this.#ctx.getWebSockets(LAPTOP_TAG)) {
      if (other !== socket && attachmentOf(other)?.machine?.name === hello.name) {
        this.#fail(other, hello.name);
        try {
          other.close(
            1008,
            "Another connector took this machine's name: start this one with --name",
          );
        } catch {
          // Already closed.
        }
      }
    }
    socket.serializeAttachment({
      laptop: { ...attachment, machine: { ...hello, connectedAt: Date.now() } },
    } satisfies LaptopAttachment);
    socket.send(JSON.stringify({ type: "welcome", name: hello.name }));
    this.#changed();
  }

  /** A machine's socket closed or failed: what it was asked fails now, rather than at its deadline. */
  closed(socket: WebSocket): void {
    const machine = attachmentOf(socket)?.machine?.name;
    if (machine === undefined) return;
    this.#fail(socket, machine);
    this.#changed();
  }

  #fail(socket: WebSocket, machine: string): void {
    for (const [id, pending] of this.#pending) {
      if (pending.socket !== socket) continue;
      this.#pending.delete(id);
      pending.settle({ ok: false, error: new LaptopOffline(machine) });
    }
  }

  /** Open sockets of machines that said hello and pinged lately. */
  #online(): { readonly socket: WebSocket; readonly machine: LaptopMachine }[] {
    const now = Date.now();
    return this.#ctx.getWebSockets(LAPTOP_TAG).flatMap((socket) => {
      const machine = attachmentOf(socket)?.machine;
      if (machine === undefined || socket.readyState !== WebSocket.READY_STATE_OPEN) return [];
      const pinged = this.#ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
      return now - Math.max(pinged, machine.connectedAt) > OFFLINE_AFTER_MS
        ? []
        : [{ socket, machine }];
    });
  }

  machines(): readonly LaptopMachine[] {
    return this.#online()
      .map(({ machine }) => machine)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** Sends one operation to the machine named `name` and waits for its answer, or for it to go. */
  #call(name: string, call: LaptopCall, waitMs: number): Promise<unknown> {
    const found = this.#online().find(({ machine }) => machine.name === name);
    if (found === undefined) return Promise.reject(new LaptopOffline(name));
    const id = String(++this.#next);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      if (!this.#pending.delete(id)) return;
      reject(new Error(`${name} did not answer within ${Math.round(waitMs / 1000)} seconds`));
    }, waitMs);
    this.#pending.set(id, {
      socket: found.socket,
      settle: (result) => {
        clearTimeout(timer);
        if (result.ok) resolve(result.value);
        else reject(result.error);
      },
    });
    try {
      // The call names what to do and where; never an environment, so no secret of the workspace reaches the machine.
      found.socket.send(JSON.stringify({ type: "call", id, ...call }));
    } catch {
      this.#pending.delete(id);
      clearTimeout(timer);
      return Promise.reject(new LaptopOffline(name));
    }
    return promise;
  }

  port(name: string): SandboxPort | undefined {
    const machine = this.machines().find((each) => each.name === name);
    if (machine === undefined) return undefined;
    const call = (operation: LaptopCall, waitMs = CALL_MS) => this.#call(name, operation, waitMs);
    const cwdOf = (options?: SandboxExecOptions) => options?.cwd ?? machine.home;
    const deadline = (options?: SandboxExecOptions) =>
      options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs };
    return {
      id: `laptop:${name}`,
      root: machine.home,
      exec: async (command, options) =>
        (await call(
          { op: "exec", command, cwd: cwdOf(options), ...deadline(options) },
          (options?.timeoutMs ?? COMMAND_MS) + GRACE_MS,
        )) as SandboxExecResult,
      readBytes: async (path) => {
        const read = (await call({ op: "read", path })) as { base64: string } | null;
        return read === null ? null : fromBase64(read.base64);
      },
      write: async (path, content) => {
        const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
        if (bytes.byteLength > MAX_FILE_BYTES)
          throw new Error(`A file sent to a laptop is at most ${MAX_FILE_BYTES} bytes`);
        await call({ op: "write", path, base64: toBase64(bytes) });
      },
      mkdir: async (path, mode) => {
        await call({ op: "mkdir", path, mode });
      },
      stat: async (path) => (await call({ op: "stat", path })) as SandboxStat | null,
      list: async (path) => (await call({ op: "list", path })) as readonly SandboxEntry[] | null,
      // A laptop is the person's own: nothing here ends or erases it.
      destroy: async () => {},
      runs: {
        start: async (key, command, options) =>
          (
            (await call({
              op: "start",
              key,
              command,
              cwd: cwdOf(options),
              ...deadline(options),
            })) as {
              started: boolean;
            }
          ).started,
        result: async (key) => (await call({ op: "result", key })) as SandboxRunState,
      },
    };
  }
}
