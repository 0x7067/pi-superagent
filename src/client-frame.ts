import {
  type ClientCommand,
  InvalidClientCommand,
  MAX_CLIENT_FRAME_CHARACTERS,
  parseClientCommand,
  type ServerEvent,
} from "./protocol.ts";

type RefusedFrame = {
  readonly event: Extract<ServerEvent, { readonly type: "error" }>;
  readonly close: { readonly code: 1002 | 1009; readonly reason: string };
};

function refuseFrame(
  code: "invalid_message" | "frame_too_large" | "invalid_command",
  message: string,
  closeCode: RefusedFrame["close"]["code"],
  reason: string,
): RefusedFrame {
  return { event: { type: "error", error: { code, message } }, close: { code: closeCode, reason } };
}

/** Decode a session socket's command, or return the protocol error and the close that follows it. */
export function decodeClientFrame(
  frame: unknown,
): { readonly command: ClientCommand } | RefusedFrame {
  if (typeof frame !== "string")
    return refuseFrame(
      "invalid_message",
      "Binary messages are not supported",
      1002,
      "Binary protocol frame",
    );
  if (frame.length > MAX_CLIENT_FRAME_CHARACTERS)
    return refuseFrame(
      "frame_too_large",
      "Command frame exceeds the size limit",
      1009,
      "Command frame too large",
    );
  try {
    return { command: parseClientCommand(frame) };
  } catch (error) {
    if (!(error instanceof InvalidClientCommand)) throw error;
    return refuseFrame("invalid_command", error.message, 1002, "Invalid command frame");
  }
}
