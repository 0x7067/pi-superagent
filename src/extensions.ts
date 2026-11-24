import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type ConversationId,
  defineDoc,
  defineExtension,
  type DocumentReader,
  type Extension,
  type JsonObject,
  type Registry,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { obj, str } from "@earendil-works/pi-schema";
import { RpcTarget } from "cloudflare:workers";
import {
  ApprovalDecision,
  BACKGROUND_EXPIRY_MS,
  CARD_MEMO,
  DECISION_KEY,
  LOAD_EXTENSION_TOOL_NAME,
  NOT_APPROVED,
} from "./approvals.ts";
import type { ApprovalCard } from "./protocol.ts";
import { enableBeforeLaptopTools } from "./laptop/tools.ts";

/**
 * Extensions a bot writes (docs/adr/0003-extensions-and-laptops.md): a JavaScript module on the workspace's computer,
 * `extensions/<name>.js`, whose tools the bot gets once the person approves its exact code in a card. Approval is
 * pinned to the code's SHA-256: each call reads the file again, and a file that changed since runs nothing until the
 * person approves the change. The code runs in a Worker Loader isolate with no network and no secrets, and acts on the
 * world only by calling the bot's own tools as nested calls, which the approvals gate sees as it sees a script's.
 *
 * First version: tools only. An extension adds no hooks, wraps, prompt sections, tasks or documents, and only the
 * workspace's bots load one; a subagent never selects this extension.
 */

export const EXTENSIONS_DIRECTORY = "extensions";
export const extensionPath = (name: string): string => `${EXTENSIONS_DIRECTORY}/${name}.js`;
/** As long as a skill's workflow.js may be: one card shows it whole. */
export const MAX_EXTENSION_CHARACTERS = 20_000;
export const MAX_EXTENSIONS = 20;
export const MAX_EXTENSION_TOOLS = 10;
export const MAX_EXTENSION_DESCRIPTION = 1_000;
/** A name that makes a tool name with each of its tools: `<extension>_<tool>`. */
export const EXTENSION_NAME = /^[a-z][a-z0-9_]{0,23}$/u;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,31}$/u;
/** The registry's extension that holds `load_extension` and every approved extension's tools. */
export const BOT_EXTENSIONS = "bot-extensions";

/** One tool of an extension, as its module describes it. */
export type ExtensionTool = {
  name: string;
  description: string;
  parameters: JsonObject;
};

/** An extension the person approved: the code they saw, its hash, and the bot it belongs to. */
export type ApprovedExtension = {
  name: string;
  /** The bot's conversation. */
  owner: number;
  hash: string;
  code: string;
  tools: ExtensionTool[];
  by: string;
  at: number;
};

/** The workspace's approved extensions. Session scope: each belongs to one bot, and names are the workspace's. */
export const BotExtensions = defineDoc<{ extensions: ApprovedExtension[] }>({
  kind: "app.bot-extensions",
  version: 1,
  scope: "session",
  initial: () => ({ extensions: [] }),
  checkpointWhen: () => false,
});

export async function readBotExtensions(
  reader: Pick<DocumentReader, "snapshot">,
  context: Context,
): Promise<ApprovedExtension[]> {
  return [...((await reader.snapshot(BotExtensions, context))?.extensions ?? [])];
}

/** The approved extensions, with those of a bot that is gone forgotten, as the session reads them on open. */
export async function liveBotExtensions(tx: Tx): Promise<ApprovedExtension[]> {
  const state = await tx.doc(BotExtensions);
  for (const each of [...state.extensions]) {
    if ((await tx.conversation(each.owner as ConversationId)) === undefined)
      state.extensions.splice(state.extensions.indexOf(each), 1);
  }
  return JSON.parse(JSON.stringify(state.extensions)) as ApprovedExtension[];
}

/** The name a tool of `extension` has among the bot's tools. */
export const extensionToolName = (extension: string, tool: string): string =>
  `${extension}_${tool}`;

/** The names of the tools `owner`'s approved extensions give it. */
export const extensionToolsOf = (
  approved: readonly ApprovedExtension[],
  owner: ConversationId | number,
): string[] =>
  approved
    .filter((each) => each.owner === owner)
    .flatMap(({ name, tools }) => tools.map((tool) => extensionToolName(name, tool.name)));

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------------------------------------------------
// The isolate.

/** What an extension's tool may call back: the bot's own tools, by name. */
export type ToolBridge = { call(name: string, args: JsonObject): Promise<JsonValue> };

/** Where an extension's code runs: describe its tools, or run one of them with the bot's tools behind `bridge`. */
export type ExtensionRunner = {
  describe(hash: string, code: string): Promise<unknown>;
  run(
    hash: string,
    code: string,
    tool: string,
    args: JsonObject,
    bridge: ToolBridge,
  ): Promise<unknown>;
};

/**
 * The isolate's entry module. It imports the extension as `./extension.js` and answers two RPC methods; `tools` in a
 * tool's second argument turns `tools.read({ path })` into a call through the Session's bridge.
 */
const HOST_MODULE = `import { WorkerEntrypoint } from "cloudflare:workers";
import * as source from "./extension.js";
const listed = () => {
  const tools = source.tools ?? source.default?.tools;
  if (!Array.isArray(tools)) throw new Error("The module exports no tools array.");
  return tools;
};
export default class Extension extends WorkerEntrypoint {
  describe() {
    return listed().map((tool) => ({
      name: tool?.name,
      description: tool?.description,
      parameters: tool?.parameters ?? { type: "object", properties: {} },
      execute: typeof tool?.execute === "function",
    }));
  }
  async run(name, args, host) {
    const tool = listed().find((each) => each?.name === name);
    if (tool === undefined) throw new Error("The extension has no tool " + name + ".");
    const tools = new Proxy({}, {
      get: (_, key) => (typeof key !== "string" || key === "then" ? undefined : (input = {}) => host.call(key, input)),
    });
    const value = await tool.execute(args, { tools });
    return value === undefined ? null : value;
  }
}
`;

/** The Session's end of the bridge, passed to the isolate by reference. */
class Bridge extends RpcTarget {
  readonly #bridge: ToolBridge;
  constructor(bridge: ToolBridge) {
    super();
    this.#bridge = bridge;
  }
  call(name: unknown, args: unknown): Promise<JsonValue> {
    if (typeof name !== "string") throw new Error("A tool's name is a string.");
    const input = args === undefined ? {} : (JSON.parse(JSON.stringify(args)) as unknown);
    if (typeof input !== "object" || input === null || Array.isArray(input))
      throw new Error(`The arguments of ${name} are one object.`);
    return this.#bridge.call(name, input as JsonObject);
  }
}

type ExtensionEntrypoint = {
  describe(): Promise<unknown>;
  run(name: string, args: JsonObject, host: Bridge): Promise<unknown>;
};

/**
 * Extensions on Cloudflare's Worker Loader: one isolate per approved code, named by its hash, with no outbound network
 * (`globalOutbound: null`), no bindings and no secrets in its env, and a CPU limit per call.
 */
export function workerLoaderRunner(loader: WorkerLoader): ExtensionRunner {
  const entry = (hash: string, code: string) =>
    loader
      .get(`extension-${hash}`, () => ({
        compatibilityDate: "2026-09-23",
        mainModule: "host.js",
        modules: { "host.js": HOST_MODULE, "extension.js": code },
        globalOutbound: null,
        env: {},
        limits: { cpuMs: 30_000 },
      }))
      .getEntrypoint() as unknown as ExtensionEntrypoint;
  return {
    describe: (hash, code) => entry(hash, code).describe(),
    run: (hash, code, tool, args, bridge) => entry(hash, code).run(tool, args, new Bridge(bridge)),
  };
}

/** The tools a module describes, or why they are not tools this workspace can offer. */
export function extensionTools(described: unknown): ExtensionTool[] | string {
  if (!Array.isArray(described) || described.length === 0)
    return "it exports no tools: export `tools`, an array of { name, description, parameters, execute }";
  if (described.length > MAX_EXTENSION_TOOLS)
    return `it exports ${described.length} tools, and an extension has ${MAX_EXTENSION_TOOLS} at most`;
  const tools: ExtensionTool[] = [];
  for (const each of described as Record<string, unknown>[]) {
    const name = each?.name;
    if (typeof name !== "string" || !TOOL_NAME.test(name))
      return `a tool's name, ${JSON.stringify(name)}, is not lowercase letters, digits and _ starting with a letter`;
    if (tools.some((tool) => tool.name === name)) return `it exports two tools named ${name}`;
    if (typeof each.description !== "string" || each.description.trim() === "")
      return `the tool ${name} has no description`;
    if (each.description.length > MAX_EXTENSION_DESCRIPTION)
      return `the description of ${name} is longer than ${MAX_EXTENSION_DESCRIPTION} characters`;
    const parameters = each.parameters as Record<string, unknown> | undefined;
    if (
      typeof parameters !== "object" ||
      parameters === null ||
      Array.isArray(parameters) ||
      parameters.type !== "object"
    )
      return `the parameters of ${name} are not a JSON Schema object ({ type: "object", properties: ... })`;
    if (each.execute !== true) return `the tool ${name} has no execute function`;
    tools.push({
      name,
      description: each.description,
      parameters: JSON.parse(JSON.stringify(parameters)) as JsonObject,
    });
  }
  return tools;
}

// ---------------------------------------------------------------------------------------------------------------------
// The card's diff.

/** The change from `before` to `after`, line by line: `+ ` added, `- ` removed, `  ` kept, `⋯` lines left out. */
export function lineDiff(before: string, after: string, context = 3): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const middle: { readonly mark: " " | "-" | "+"; readonly line: string }[] = [];
  if (x.length * y.length > 4_000_000) {
    middle.push(...x.map((line) => ({ mark: "-" as const, line })));
    middle.push(...y.map((line) => ({ mark: "+" as const, line })));
  } else {
    // The longest common subsequence of the changed middle, from the end, then read forward.
    const width = y.length + 1;
    const table = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i -= 1)
      for (let j = y.length - 1; j >= 0; j -= 1)
        table[i * width + j] =
          x[i] === y[j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push({ mark: " ", line: x[i] ?? "" });
        i += 1;
        j += 1;
      } else if (
        i < x.length &&
        (j >= y.length || (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))
      ) {
        middle.push({ mark: "-", line: x[i] ?? "" });
        i += 1;
      } else {
        middle.push({ mark: "+", line: y[j] ?? "" });
        j += 1;
      }
    }
  }
  const all = [
    ...a.slice(0, start).map((line) => ({ mark: " " as const, line })),
    ...middle,
    ...a.slice(endA).map((line) => ({ mark: " " as const, line })),
  ];
  const near = (index: number) =>
    all.slice(Math.max(0, index - context), index + context + 1).some(({ mark }) => mark !== " ");
  const lines: string[] = [];
  let skipped = false;
  all.forEach(({ mark, line }, index) => {
    if (mark === " " && !near(index)) {
      if (!skipped) lines.push("⋯");
      skipped = true;
      return;
    }
    skipped = false;
    lines.push(`${mark} ${line}`);
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// The tools.

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const refused = (value: string) => ({ ...text(value), isError: true });

/** What `load_extension` keeps between asking and the person's answer: exactly the code the card showed. */
type PendingLoad = { hash: string; code: string; tools: ExtensionTool[] };
const PENDING_MEMO = "extensions.pending";

export type BotExtensionsOptions = {
  readonly registry: Registry;
  /** Where extensions run; undefined in a deployment without the `LOADER` binding, which then loads none. */
  readonly runner: () => ExtensionRunner | undefined;
  /** The verified person whose message the conversation's current run answers, if any, as the approvals gate reads it. */
  readonly person: (
    conversationId: ConversationId,
    context: Context,
  ) => Promise<string | undefined>;
};

/** The bot extensions in the registry: what `refresh` installed last, and the tools a bot enables. */
export type BotExtensionsRegistry = {
  /** Builds the extension from the approved ones and installs it in place of the one before. */
  refresh(approved: readonly ApprovedExtension[]): void;
  /** The extension installed now. */
  extension(): Extension;
  /** `load_extension`, which every bot keeps. */
  readonly tool: ToolRegistration;
  /** The registrations of the tools `owner`'s extensions give it, read in `tx`. */
  toolsOf(tx: Tx, owner: ConversationId): Promise<ToolRegistration[]>;
};

export const LOAD_EXTENSION_DESCRIPTION =
  "Load the extension extensions/<name>.js from the computer, which gives you the tools it defines. The person " +
  "approves its exact code first, in a card that shows it, or what changed since they last approved it, and this call " +
  "waits for their answer. Any later edit of the file stops its tools until you load it again and they approve the " +
  "change. An extension is an ES module that exports `tools`, an array of { name, description, parameters (a JSON " +
  "Schema object), execute(args, { tools }) }; each becomes your tool <extension>_<name>. It runs in a sealed isolate " +
  "with no network, files or secrets, and acts only through your own tools: `await tools.<tool>(args)` returns that " +
  "tool's output and throws its error, and the same approvals apply to those calls. execute returns a string or JSON. " +
  "Write one only when a person wants a capability you will reuse. load_extension checks that the module loads " +
  "before it asks the person, and says what is wrong when it does not.";

export function botExtensionsRegistry(options: BotExtensionsOptions): BotExtensionsRegistry {
  const { registry } = options;
  let approved: readonly ApprovedExtension[] = [];

  /** The registrations of one approved extension's tools: each checks, at every call, that it is still the one approved. */
  const registrations = (record: ApprovedExtension): ToolRegistration[] =>
    record.tools.map((tool) => {
      const name = extensionToolName(record.name, tool.name);
      return {
        name,
        description: `${tool.description} (From your extension ${record.name}, ${extensionPath(record.name)}.)`,
        parameters: tool.parameters,
        execute: async (args, api, context) => {
          const current = (await readBotExtensions(api, context)).find(
            (each) => each.name === record.name,
          );
          if (current === undefined || current.owner !== api.conversationId)
            return refused(`${name} is not one of your tools.`);
          const runner = options.runner();
          if (runner === undefined) return refused("This deployment runs no extensions.");
          if (api.env === undefined) return refused("This conversation has no computer.");
          const file = await api.env.readTextFile(extensionPath(record.name), context);
          if (!file.ok || (await sha256(file.value)) !== current.hash)
            return refused(
              `${extensionPath(record.name)} ${file.ok ? "changed" : "is gone"} since the person approved it, so ` +
                `${name} did not run. Call ${LOAD_EXTENSION_TOOL_NAME} with name "${record.name}" to show them the ` +
                "change.",
            );
          const own = new Set(extensionToolsOf(approved, current.owner));
          const bridge: ToolBridge = {
            call: async (tool, input) => {
              if (tool === LOAD_EXTENSION_TOOL_NAME || own.has(tool))
                throw new Error(`An extension cannot call ${tool}.`);
              const nested = await api.executeTool(tool, input, context);
              if (nested.isError) throw new Error(nestedError(tool, nested));
              return nested.structuredOutput ?? "";
            },
          };
          try {
            const value = await runner.run(
              current.hash,
              current.code,
              tool.name,
              args as JsonObject,
              bridge,
            );
            return text(typeof value === "string" ? value : (JSON.stringify(value) ?? "null"));
          } catch (error) {
            return refused(
              `${name} failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
      } satisfies ToolRegistration;
    });

  const loadTool: ToolRegistration = {
    name: LOAD_EXTENSION_TOOL_NAME,
    description: LOAD_EXTENSION_DESCRIPTION,
    parameters: obj({
      name: str({
        pattern: EXTENSION_NAME.source,
        description: "The extension's name: its file is extensions/<name>.js",
      }),
    }),
    replay: "safe",
    // The call parks on the person, which a script's nested call cannot.
    callers: ["model"],
    execute: async (args, api, context) => {
      const { name } = args as { readonly name: string };
      const answered = await api.readSignal(ApprovalDecision, DECISION_KEY, context);
      if (answered !== undefined) {
        if ("expired" in answered) return refused(NOT_APPROVED.expired);
        const { decision, by } = answered.value;
        if (decision === "deny" || decision === "dismissed") return refused(NOT_APPROVED[decision]);
        const pending = await api.memo<PendingLoad>(PENDING_MEMO, context);
        if (pending === undefined) return refused("Nothing was waiting to load.");
        return install(api, name, pending, by, context);
      }
      const runner = options.runner();
      if (runner === undefined) return refused("Not loaded: this deployment runs no extensions.");
      if (api.env === undefined) return refused("Not loaded: this conversation has no computer.");
      if (!EXTENSION_NAME.test(name))
        return refused(
          "Not loaded: a name is lowercase letters, digits and _, starting with a letter.",
        );
      const path = extensionPath(name);
      const file = await api.env.readTextFile(path, context);
      if (!file.ok)
        return refused(
          file.error.code === "not_found"
            ? `Not loaded: there is no ${path} on the computer. Write it first.`
            : `Not loaded: the computer could not read ${path}: ${file.error.message}`,
        );
      const code = file.value;
      if (code.length > MAX_EXTENSION_CHARACTERS)
        return refused(
          `Not loaded: ${path} is longer than ${MAX_EXTENSION_CHARACTERS} characters.`,
        );
      const hash = await sha256(code);
      const all = await readBotExtensions(api, context);
      const current = all.find((each) => each.name === name);
      if (current !== undefined && current.owner !== api.conversationId)
        return refused(
          `Not loaded: another bot of this workspace has an extension named ${name}. Choose another name.`,
        );
      if (current === undefined && all.length >= MAX_EXTENSIONS)
        return refused(
          `Not loaded: this workspace has ${MAX_EXTENSIONS} extensions, the most it keeps.`,
        );
      if (current?.hash === hash) {
        const names = current.tools.map((tool) => extensionToolName(name, tool.name));
        await api.commit((tx) => enable(tx, api.conversationId, names, []), context);
        return text(
          `${path} is loaded as the person approved it, with no change since. Your tools from it: ${names.join(", ")}.`,
        );
      }
      // Described in the sealed isolate, with no tools behind it, before the person is asked: a module that does not
      // load or describes no tools never reaches them.
      let tools: ExtensionTool[] | string;
      try {
        tools = extensionTools(await runner.describe(hash, code));
      } catch (error) {
        tools = `it does not load: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (typeof tools === "string") return refused(`Not loaded: ${tools}.`);
      const taken = clashes(
        api,
        name,
        tools.map((tool) => extensionToolName(name, tool.name)),
        all,
      );
      if (taken.length > 0)
        return refused(`Not loaded: this workspace already has a tool named ${taken.join(", ")}.`);
      await api.memo<PendingLoad>(PENDING_MEMO, { hash, code, tools }, context);
      // Background work (no person in the run) waits 30 minutes, as an approval does; decided once per call.
      const background = await api.memo(
        "extensions.background",
        (await options.person(api.conversationId, context)) === undefined,
        context,
      );
      const until = background
        ? await api.memo("extensions.until", api.now() + BACKGROUND_EXPIRY_MS, context)
        : undefined;
      const card: ApprovalCard = {
        kind: "extension",
        action: LOAD_EXTENSION_TOOL_NAME,
        target: path,
        title:
          current === undefined
            ? `Load the extension ${name}`
            : `Load the changed extension ${name}`,
        inputs: [
          {
            label: "Tools",
            value: tools
              .map((tool) => `${extensionToolName(name, tool.name)}: ${tool.description}`)
              .join("\n"),
          },
        ],
        code:
          current === undefined
            ? { text: code, diff: false }
            : { text: lineDiff(current.code, code), diff: true },
        tool: LOAD_EXTENSION_TOOL_NAME,
        askedAt: await api.memo("extensions.askedAt", api.now(), context),
        ...(until === undefined ? {} : { expiresAt: until }),
        offerAlways: false,
      };
      await api.memo(CARD_MEMO, card as unknown as JsonObject, context);
      return {
        sleep: {
          signals: [ApprovalDecision.key(DECISION_KEY)],
          ...(until === undefined ? {} : { until }),
        },
      };
    },
  };

  /** Records the approved code, gives its tools to the bot and takes away the ones it no longer has. */
  const install = async (
    api: ToolExecutionApi,
    name: string,
    pending: PendingLoad,
    by: string,
    context: Context,
  ) => {
    const owner = api.conversationId;
    const names = pending.tools.map((tool) => extensionToolName(name, tool.name));
    const outcome = await api.commit(async (tx) => {
      const state = await tx.doc(BotExtensions);
      const index = state.extensions.findIndex((each) => each.name === name);
      const before = state.extensions[index];
      if (before !== undefined && before.owner !== owner) return { taken: true as const };
      // Another card may have been approved meanwhile with a tool of the same name.
      const clash = clashes(api, name, names, state.extensions);
      if (clash.length > 0) return { clash };
      const record: ApprovedExtension = {
        name,
        owner,
        hash: pending.hash,
        code: pending.code,
        tools: pending.tools,
        by,
        at: api.now(),
      };
      if (before === undefined) state.extensions.push(record);
      else state.extensions[index] = record;
      const dropped = (before?.tools ?? [])
        .map((tool) => extensionToolName(name, tool.name))
        .filter((each) => !names.includes(each));
      await enable(tx, owner, names, dropped);
      return { approved: JSON.parse(JSON.stringify(state.extensions)) as ApprovedExtension[] };
    }, context);
    if ("taken" in outcome)
      return refused(
        `Not loaded: another bot of this workspace took the name ${name} meanwhile. Choose another name.`,
      );
    if (outcome.approved === undefined)
      return refused(
        `Not loaded: this workspace has a tool named ${(outcome.clash ?? []).join(", ")} by now. Rename the tool and ` +
          "load it again.",
      );
    refresh(outcome.approved);
    return text(
      `The person approved ${extensionPath(name)}. Your tools from it: ${names.join(", ")}. An edit of the file stops ` +
        "them until the person approves the change.",
    );
  };

  const build = (list: readonly ApprovedExtension[]): Extension =>
    defineExtension({
      name: BOT_EXTENSIONS,
      tools: [loadTool, ...list.flatMap(registrations)],
    });
  let installed = build([]);
  registry.install(installed);
  const refresh = (list: readonly ApprovedExtension[]) => {
    approved = list;
    installed = build(list);
    registry.install(installed);
  };
  return {
    refresh,
    extension: () => installed,
    tool: loadTool,
    toolsOf: async (tx, owner) => {
      const names = new Set(extensionToolsOf((await tx.doc(BotExtensions)).extensions, owner));
      return (installed.tools ?? []).filter((tool) => names.has(tool.name));
    },
  };
}

/**
 * The names among `names`, the tools extension `name` would give its bot, that are already a tool's: a tool the
 * workspace registers, load_extension, or a tool of another approved extension. The same extension's own previous
 * tools are not a clash, since its new ones replace them.
 */
function clashes(
  api: Pick<ToolExecutionApi, "registry">,
  name: string,
  names: readonly string[],
  approved: readonly ApprovedExtension[],
): string[] {
  const others = new Set([
    LOAD_EXTENSION_TOOL_NAME,
    ...api.registry
      .tools()
      .filter(({ extension }) => extension.name !== BOT_EXTENSIONS)
      .map(({ tool }) => tool.name),
    ...approved
      .filter((each) => each.name !== name)
      .flatMap((each) => each.tools.map((tool) => extensionToolName(each.name, tool.name))),
  ]);
  return names.filter((each) => others.has(each));
}

/** A nested call's error, as an extension's code reads it. */
function nestedError(
  tool: string,
  result: {
    readonly structuredOutput?: JsonValue;
    readonly diagnostics: readonly { readonly message: string }[];
  },
): string {
  if (typeof result.structuredOutput === "string" && result.structuredOutput !== "")
    return result.structuredOutput;
  const messages = result.diagnostics.map(({ message }) => message).join(" ");
  return messages === "" ? `${tool} failed.` : messages;
}

/** Enables `names` in a bot's stored agent and removes `dropped`. */
async function enable(
  tx: Tx,
  conversationId: ConversationId,
  names: readonly string[],
  dropped: readonly string[],
): Promise<void> {
  const agent = await tx.doc(AgentDoc, conversationId);
  if (!Array.isArray(agent.tools)) return;
  for (const name of dropped) {
    const at = agent.tools.indexOf(name);
    if (at >= 0) agent.tools.splice(at, 1);
  }
  for (const name of names) enableBeforeLaptopTools(agent.tools, name);
}
