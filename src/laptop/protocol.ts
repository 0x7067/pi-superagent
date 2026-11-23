/**
 * The laptop connector's protocol: what a person's own machine and the workspace say over the one socket the machine
 * opens (src/laptop/connector.mjs, the CLI daemon the Mac app runs too). The machine dials out with a device token and
 * opens no port; the workspace asks, the machine answers.
 *
 *   machine → workspace   {"type":"hello", name, os, shell, home, version}     once, first
 *                         {"type":"result", id, ok: true, value}               an answer
 *                         {"type":"result", id, ok: false, error}              a refusal or failure
 *                         {"type":"ping"}                                      every PING_EVERY_MS; answered "pong"
 *                                                                              without waking the workspace
 *   workspace → machine   {"type":"welcome", name}                             the hello was taken
 *                         {"type":"call", id, op, ...}                         one operation (LaptopCall)
 *
 * No frame from the workspace ever carries an environment variable: a command runs with the machine's own logins and
 * environment, and the workspace's secrets never leave it.
 */

/** The protocol's version; a machine that speaks another one is refused with a line that names both. */
export const LAPTOP_PROTOCOL = 1;

/** The tag of a machine's socket in the Session, beside its device's tag. */
export const LAPTOP_TAG = "laptop";

/** A machine's keep-alive, which the Session answers without waking (`setWebSocketAutoResponse`). */
export const LAPTOP_PING = '{"type":"ping"}';
export const LAPTOP_PONG = '{"type":"pong"}';
/** How often a machine pings, and how long without one before the workspace counts it offline. */
export const PING_EVERY_MS = 20_000;
export const OFFLINE_AFTER_MS = 65_000;

/** The most bytes one file read or write carries; a bigger file is refused with a line that says so. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** The most bytes of each output stream a command returns; the rest is cut from the start. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/** What a machine says of itself as it connects. */
export type LaptopHello = {
  /** The name the bot picks it by: the machine's own host name unless the person gave another. */
  readonly name: string;
  /** `macOS 15.1 (arm64)`, `Linux 6.8 (x64)`. */
  readonly os: string;
  /** The person's login shell, which runs every command: `/bin/zsh`. */
  readonly shell: string;
  /** The home folder, where relative paths resolve and commands start. */
  readonly home: string;
};

/** A connected machine as the workspace lists it. */
export type LaptopMachine = LaptopHello & {
  /** When it connected, in milliseconds since the epoch. */
  readonly connectedAt: number;
};

export type LaptopCall =
  | {
      readonly op: "exec";
      readonly command: string;
      readonly cwd: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly op: "start";
      readonly key: string;
      readonly command: string;
      readonly cwd: string;
      readonly timeoutMs?: number;
    }
  | { readonly op: "result"; readonly key: string }
  | { readonly op: "read"; readonly path: string }
  | { readonly op: "write"; readonly path: string; readonly base64: string }
  | { readonly op: "mkdir"; readonly path: string; readonly mode: number }
  | { readonly op: "stat"; readonly path: string }
  | { readonly op: "list"; readonly path: string };

export type LaptopFrame =
  | ({ readonly type: "hello"; readonly version: number } & LaptopHello)
  | { readonly type: "result"; readonly id: string; readonly ok: true; readonly value: unknown }
  | { readonly type: "result"; readonly id: string; readonly ok: false; readonly error: string };

const MAX_FIELD = 512;

const field = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_FIELD
    ? value.trim()
    : undefined;

/** A machine's name as a bot writes it: letters, digits, dots, dashes and underscores, 1 to 64 of them. */
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** A frame a machine sent, or undefined when it is not one this protocol has. */
export function parseLaptopFrame(text: string): LaptopFrame | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const frame = value as Record<string, unknown>;
  if (frame.type === "hello") {
    const name = field(frame.name);
    const os = field(frame.os);
    const shell = field(frame.shell);
    const home = field(frame.home);
    if (
      name === undefined ||
      !MACHINE_NAME.test(name) ||
      os === undefined ||
      shell === undefined ||
      home === undefined ||
      !home.startsWith("/") ||
      typeof frame.version !== "number"
    )
      return undefined;
    return { type: "hello", version: frame.version, name, os, shell, home };
  }
  if (frame.type === "result" && typeof frame.id === "string") {
    if (frame.ok === true) return { type: "result", id: frame.id, ok: true, value: frame.value };
    if (frame.ok === false)
      return {
        type: "result",
        id: frame.id,
        ok: false,
        error: typeof frame.error === "string" ? frame.error : "The machine refused the call",
      };
  }
  return undefined;
}
