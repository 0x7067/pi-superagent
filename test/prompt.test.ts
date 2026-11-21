import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
} from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { DEPLOYED_VERSION_TOOL_NAME, deployedVersionTool } from "../src/tools.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };
/** The commit the promoted Worker runs in this session, as `deployed_version` reports it. */
const COMMIT = "1a2b3c4d5e6f7890abcdef1234567890abcdef12";

const textOf = (message: Message): string => {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
};

/** Everything the transcript's system messages put at the top of each request: the prompt and its sections. */
const promptOfMessages = (messages: readonly Message[]): string =>
  messages
    .flatMap((message) => {
      if ((message.role as string) !== "system") return [];
      const system = message as Extract<Message, { role: "system" }>;
      return [
        textOf(system),
        ...Object.values(system.sections ?? {}).filter((text): text is string => text !== null),
      ];
    })
    .join("\n");

/** The prompt the main agent's first request carries, and the tools that request offers it. */
async function promptOf(
  repo: string | undefined,
  servesOwnCode = repo !== undefined,
): Promise<{
  readonly prompt: string;
  readonly tools: readonly string[];
}> {
  const faux = fauxProvider();
  const sent: Message[][] = [];
  const step: FauxResponseStep = (request) => {
    sent.push([...request.messages]);
    return fauxAssistantMessage([fauxText("The repository's own files say so.")]);
  };
  faux.setResponses(Array.from({ length: 10 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    version: COMMIT,
    ...(repo === undefined ? {} : { repo }),
    servesOwnCode,
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  try {
    const main = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const settled = await (
      await main.submit({ type: "input", content: "What can you do?" }, context)
    ).wait(context);
    expect(settled.status).toBe("done");
    const prompt = promptOfMessages(sent.at(-1) ?? []);
    return { prompt, tools: agent.mainTools };
  } finally {
    await harness.close(context);
  }
}

describe("the main agent's prompt", () => {
  it("names its own code as the repository it serves, deployed at the commit deployed_version reports", async () => {
    const { prompt, tools } = await promptOf("0x7067/pi-superagent");

    expect(prompt).toContain(
      "The repository this session serves, 0x7067/pi-superagent, is your own code: your tools, your extensions " +
        "and this prompt are files in it, and the Worker you run in is that repository's deployment, whose " +
        "commit deployed_version reports.",
    );
    // A question about what it can do is answered from those files, not from what the model remembers.
    expect(prompt).toContain(
      "When someone asks what you can do, read those files before you call a capability unavailable.",
    );
    // The prompt names a tool the main agent has, and that tool answers with this deployment's commit.
    expect(tools).toContain(DEPLOYED_VERSION_TOOL_NAME);
    const answer = await deployedVersionTool(COMMIT).execute();
    expect(answer.output).toEqual([
      { type: "text", text: `The deployed Worker runs commit ${COMMIT}.` },
    ]);
  });

  // A workspace a person created serves no repository, and an instance serves another team's: neither is the agent's
  // own code, so neither prompt says it is.
  it("says nothing of its own code in a workspace without a repository", async () => {
    const { prompt } = await promptOf(undefined);

    expect(prompt).not.toContain("is your own code");
    expect(prompt).not.toContain("read those files before you call a capability unavailable");
  });

  it("does not call another team's repository its own code", async () => {
    const { prompt } = await promptOf("ravn/product", false);

    expect(prompt).not.toContain("is your own code");
  });

  it("offers the gh read path only in a workspace that serves a repository through the GitHub connector", () => {
    const github = { api: async () => ({ status: 200, body: "{}" }) };
    const connected = createAgent({ sessionKey: "test", repo: "acme/widgets", github });
    const none = createAgent({ sessionKey: "test" });
    expect(connected.mainTools).toContain("gh");
    expect(none.mainTools).not.toContain("gh");
    expect(none.chatTools).not.toContain("gh");
  });
});
