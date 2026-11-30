import type { ApprovalOperation } from "./approval-protocol.ts";

/**
 * What a call would do. A call that makes several writes (a shell line) lists each in `parts`, so a rule covers the call
 * only when it covers every one of them.
 */
export type Operation = ApprovalOperation & { readonly parts?: readonly ApprovalOperation[] };

/** A call's arguments, as every reader here takes them. */
type Args = Readonly<Record<string, unknown>>;
/** A tool call, as the gate and a card read it. */
export type Call = { readonly name: string; readonly arguments: Args };

/**
 * What one tool's call would do outward, or undefined when it acts on nothing outside. `name` is the tool's, for a line
 * that covers several tools by a prefix.
 */
type Describe = (args: Args, name: string) => Operation | undefined;
/**
 * The outward tools by name. A key ending in `*` covers every tool whose name starts with the rest, for tools a
 * workspace adds by name, such as an MCP server's (`mcp__*`); a tool's own name wins over a prefix.
 */
export type Outward = Readonly<Record<string, Describe>>;

/** The line of `outward` that describes the tool `name`: its own, else the longest prefix that covers it. */
function outwardLine(outward: Outward, name: string): Describe | undefined {
  const own = outward[name];
  if (own !== undefined) return own;
  let found: { readonly prefix: string; readonly describe: Describe } | undefined;
  for (const [key, describe] of Object.entries(outward)) {
    if (!key.endsWith("*")) continue;
    const prefix = key.slice(0, -1);
    if (name.startsWith(prefix) && (found === undefined || prefix.length > found.prefix.length))
      found = { prefix, describe };
  }
  return found?.describe;
}

/** Describes a call with the exact tool descriptor or its most specific prefix descriptor. */
export function describeOutwardCall(outward: Outward, call: Call): Operation | undefined {
  return outwardLine(outward, call.name)?.(call.arguments, call.name);
}
