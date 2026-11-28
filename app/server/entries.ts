// The entries a conversation's view holds, built as the Worker stores them (pi-ai's messages under pi-durable's entries),
// and the one operation that adds an entry to a view a socket holds.
import type { UserMessage } from "@earendil-works/pi-ai";
import { send, type Socket } from "./core.ts";

export const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
/** What a reply that cost something reports: the footer folds it away, and the fixed sums keep the words fixed. */
export const spent = {
  input: 1200,
  output: 340,
  cacheRead: 8400,
  cacheWrite: 0,
  totalTokens: 9940,
  cost: { input: 0.0012, output: 0.0034, cacheRead: 0.0008, cacheWrite: 0, total: 0.0054 },
};
// Entries are stamped a minute apart from a fixed instant (2023-11-14 22:13:20 UTC), long before any test runs, so the
// transcript's times are fixed: an entry's id says its time.
export const stamp = (id: number): number => 1_700_000_000_000 + id * 60_000;
/** A chart a person attached: what a real entry holds, a type and its bytes in base64 (120 by 80 pixels). */
export const CHART =
  "iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAwUlEQVR42u3csQ2AIBRFUbYgcQKHdUoaWzaQDaQgfEg4N68lxBMrC1MprwUsfQoJNGjQAg0aNALQoAUaNGiBBi3QoEHreOicr+5AgwYNGjRo0KBBgwa9B/SMe0GDBg0aNGjQpz0waNCgQYMGDRo0aNCgQYMGDRr0yMWrzoIGDRo0aNCgQcecrc/dHWjQoEGDBg0aNGjQoEGDBg0aNGjQoEGDXg/tH+b/m/JGazzQoEELNGjQCECDFmjQoBUD7fNQzBr6k2DFSriMAgAAAABJRU5ErkJggg==";
/** One image part of a message, as pi-ai's user content holds it. */
export const image = (data: string = CHART, mimeType = "image/png") => ({
  type: "image" as const,
  data,
  mimeType,
});
export const user = (id: number, conversationId: number, content: UserMessage["content"]) => ({
  id,
  conversationId,
  kind: "pi.user",
  model: [{ role: "user", content, timestamp: stamp(id) }],
});
export const message = (text: string, at = 2, used: typeof usage = usage) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "faux",
  provider: "faux",
  model: "faux",
  usage: used,
  stopReason: "stop",
  timestamp: stamp(at),
});
export const assistant = (
  id: number,
  conversationId: number,
  text: string,
  used: typeof usage = usage,
) => ({
  id,
  conversationId,
  kind: "pi.assistant",
  model: [message(text, id, used)],
});
export type Call = { id: string; name: string; arguments: Record<string, unknown> };
/** An assistant entry that calls tools: its text (maybe none), then the calls. */
export const requesting = (
  id: number,
  text: string,
  calls: Call[],
  used: typeof usage = usage,
) => ({
  id,
  conversationId: 1,
  kind: "pi.assistant",
  model: [
    {
      ...message(text, id, used),
      stopReason: "toolUse",
      content: [
        ...(text === "" ? [] : [{ type: "text", text }]),
        ...calls.map((call) => ({ type: "toolCall", ...call })),
      ],
    },
  ],
});
/** The result of a tool call, with the diagnostics a tool reports (their rendered block ends the content). */
export const resulting = (
  id: number,
  call: { id: string; name: string },
  text: string,
  extra: {
    isError?: boolean;
    details?: unknown;
    nestedCalls?: unknown;
    diagnostics?: { severity: string; code?: string; message: string }[];
  } = {},
) => ({
  id,
  conversationId: 1,
  kind: "pi.tool-result",
  model: [
    {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [
        { type: "text", text },
        ...(extra.diagnostics === undefined
          ? []
          : [{ type: "text", text: "<harness>\nrendered diagnostics\n</harness>" }]),
      ],
      isError: extra.isError ?? false,
      timestamp: stamp(id),
      ...(extra.details === undefined ? {} : { details: extra.details }),
      ...(extra.nestedCalls === undefined ? {} : { nestedCalls: extra.nestedCalls }),
    },
  ],
  data: { diagnostics: extra.diagnostics ?? [] },
});

/** The entries of session s-history and s-gap, whose older ones a client pages in: 2 to 21, alternating. */
export const stored = (id: number): unknown =>
  id % 2 === 0 ? user(id, 1, `Question ${id}`) : assistant(id, 1, `Answer ${id}`);
export const range = (from: number, to: number): unknown[] =>
  Array.from({ length: to - from + 1 }, (_, index) => stored(from + index));

/** Appends one entry to the view the socket holds of a conversation, as the server's operations do. */
export const append = (socket: Socket, conversationId: number, entry: unknown): void => {
  const at = socket.data.entries.get(conversationId) ?? 0;
  socket.data.entries.set(conversationId, at + 1);
  send(socket, {
    type: "conversation.ops",
    conversationId,
    ops: [["p", ["entries"], at, 0, [entry]]],
  });
};
