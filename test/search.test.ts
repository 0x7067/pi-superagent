import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  ConversationTranscript,
  type ConversationView,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { isEmptyAnswerNudge } from "../src/empty-answer.ts";
import { createChat } from "../src/person-chat.ts";
import { initialSessionState, sessionReducer } from "../src/client/session-state.ts";
import { GROUP_RELAY_KIND, PERSON_INPUT_KIND } from "../src/protocol.ts";
import {
  SEARCH_HISTORY_TOOL_NAME,
  conversationSearchExtension,
  searchHistoryTool,
  searchConversations,
  searchConversationsTool,
} from "../src/search.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" };

const historySearchExtension = defineExtension({
  name: "history-search",
  tools: [searchHistoryTool, searchConversationsTool],
});

async function openHarness(responses: readonly FauxResponseStep[]): Promise<Harness> {
  const faux = fauxProvider();
  faux.setResponses([...responses]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(historySearchExtension);
  registry.install(conversationSearchExtension);
  return Harness.open(new MemoryStorage(), { models, registry }, context);
}

async function ask(conversation: Conversation, content: string) {
  const submission = await conversation.submit({ type: "input", content }, context);
  const settled = await submission.wait(context);
  if (settled.status !== "done" || settled.type !== "input") {
    throw new Error(`Submission did not finish: ${settled.status}`);
  }
  return settled;
}

const searchFrom = (harness: Harness, term: string) => searchConversations(harness, term, context);

describe("conversation search", () => {
  it("finds user and assistant messages across the main conversation and a person's chats, skipping ownerless forks", async () => {
    const harness = await openHarness([
      fauxAssistantMessage([fauxText("Postgres with one database per tenant.")]),
      fauxAssistantMessage([fauxText("Weather looks fine.")]),
      fauxAssistantMessage([fauxText("Added a retry around the Postgres migration step.")]),
    ]);
    try {
      const root = await harness.root(context);
      await root.configure({ model }, context);
      const question = await ask(root, "Which DATABASE should we use?");
      const fork = await root.fork(question.answer, { ownership: { kind: "ownerless" } }, context);
      await ask(fork, "What about the weather?");

      // A chat a person started is searched, and PERSON_INPUT_KIND searches only the person's own text rather than
      // wrapper instructions around it.
      const made = await harness.commit((tx) => createChat(tx), context);
      const worker = (await harness.conversation(made.id, context))!;
      await worker.configure({ model }, context);
      const workerSubmission = await worker.submit(
        {
          type: "input",
          content: "INTERNAL_SECRET_WRAPPER\n\n[lena]\nCheck the database migration retry.",
          entry: {
            kind: PERSON_INPUT_KIND,
            data: { author: "lena", text: "Check the database migration retry.", images: [] },
          },
        },
        context,
      );
      const workerSettled = await workerSubmission.wait(context);
      if (workerSettled.status !== "done" || workerSettled.type !== "input") {
        throw new Error("Worker submission did not settle");
      }

      // A conversation an older version let a person fork is not searched: it is not one of the session's.
      await expect(searchFrom(harness, "weather")).resolves.toEqual({
        truncated: false,
        matches: [],
      });
      // Private worker wrapper text is never matched when PERSON_INPUT_KIND carries the person's words.
      await expect(searchFrom(harness, "internal_secret_wrapper")).resolves.toEqual({
        truncated: false,
        matches: [],
      });
      // Matches across both the chat and the main conversation are returned newest-first.
      const databaseHits = await searchFrom(harness, "database");
      expect(databaseHits.truncated).toBe(false);
      expect(databaseHits.matches).toEqual([
        {
          conversationId: worker.id,
          entryId: workerSettled.entry,
          role: "user",
          author: "lena",
          snippet: "Check the database migration retry.",
          at: expect.any(Number),
        },
        {
          conversationId: root.id,
          entryId: question.answer,
          role: "assistant",
          snippet: "Postgres with one database per tenant.",
          at: expect.any(Number),
        },
        {
          conversationId: root.id,
          entryId: question.entry,
          role: "user",
          snippet: "Which DATABASE should we use?",
          at: expect.any(Number),
        },
      ]);

      const migrationHits = await searchFrom(harness, "migration");
      expect(migrationHits.matches).toEqual([
        {
          conversationId: worker.id,
          entryId: workerSettled.answer,
          role: "assistant",
          snippet: "Added a retry around the Postgres migration step.",
          at: expect.any(Number),
        },
        {
          conversationId: worker.id,
          entryId: workerSettled.entry,
          role: "user",
          author: "lena",
          snippet: "Check the database migration retry.",
          at: expect.any(Number),
        },
      ]);
      await expect(searchFrom(harness, "  ")).rejects.toThrow("Search term must contain text");
    } finally {
      await harness.close(context);
    }
  });
});

describe("history search subagent", () => {
  it("searches ordinary turns while excluding search turns and unowned conversations", async () => {
    const harness = await openHarness([
      // An ordinary turn in a conversation that is not one of the session's.
      fauxAssistantMessage([fauxText("Postgres replicas should stay regional.")]),
      // Seed, in the root: the decision.
      fauxAssistantMessage([fauxText("Decision: Postgres, one database per tenant.")]),
      // The root delegates.
      fauxAssistantMessage(
        [fauxToolCall(SEARCH_HISTORY_TOOL_NAME, { question: "Did we pick postgres?" })],
        { stopReason: "toolUse" },
      ),
      // Child searches, then answers.
      fauxAssistantMessage([fauxToolCall("search_conversations", { term: "postgres" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Yes, Postgres, per the earlier conversation.")]),
      // The root reports.
      fauxAssistantMessage([fauxText("Yes, you picked Postgres.")]),
    ]);
    try {
      const root = await harness.root(context);
      await root.configure({ model, tools: [searchHistoryTool] }, context);
      const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      await other.configure({ model }, context);
      await ask(other, "Keep the Postgres replicas regional.");

      const rootDecision = await ask(root, "Let's decide on the database.");
      await ask(root, "Did we pick postgres?");
      const [final, toolResult] = (
        await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 3), context)
      ).items;
      expect(final?.model?.[0]).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "Yes, you picked Postgres." }],
      });
      const children = (
        await harness.commit(
          (tx) => tx.scanConversations({ ownerConversationId: root.id }, 10),
          context,
        )
      ).items;
      expect(children).toHaveLength(1);
      const child = children[0]!;
      expect(toolResult?.model?.[0]).toMatchObject({
        role: "toolResult",
        toolName: SEARCH_HISTORY_TOOL_NAME,
        content: [{ type: "text", text: "Yes, Postgres, per the earlier conversation." }],
        details: { conversationId: child.id },
      });

      // The child found the main conversation's ordinary turn. It did not find the unowned conversation, its own
      // conversation, or the user and assistant messages of the turn that invoked search.
      const childEntries = (
        await harness.commit((tx) => tx.scanEntries({ conversationId: child.id }, 20), context)
      ).items;
      const search = childEntries.find((entry) => entry.model?.[0]?.role === "toolResult")
        ?.model?.[0];
      expect(search).toMatchObject({ role: "toolResult", toolName: "search_conversations" });
      const text =
        search?.role === "toolResult" && search.content[0]?.type === "text"
          ? search.content[0].text
          : "";
      const { matches } = JSON.parse(text) as {
        matches: Array<{ conversationId: number; entryId: number; role: string; snippet: string }>;
      };
      expect(matches).toEqual([
        {
          conversationId: root.id,
          entryId: rootDecision.answer,
          role: "assistant",
          snippet: "Decision: Postgres, one database per tenant.",
          at: expect.any(Number),
        },
      ]);

      // Completed search turns remain outside the corpus for later searches too.
      await expect(searchFrom(harness, "postgres")).resolves.toEqual({
        truncated: false,
        matches,
      });
    } finally {
      await harness.close(context);
    }
  });

  it("keeps an answer recovered by the empty-answer nudge inside the search turn it answers", async () => {
    const harness = await openHarness([
      // An ordinary turn, nudged once: its answer stays searchable, and the nudge's own words are never a match.
      fauxAssistantMessage([fauxThinking("Postgres, probably.")]),
      fauxAssistantMessage([fauxText("Decision: Postgres, one database per tenant.")]),
      fauxAssistantMessage(
        [fauxToolCall(SEARCH_HISTORY_TOOL_NAME, { question: "Did we pick postgres?" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("search_conversations", { term: "postgres" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Yes, Postgres, per the earlier conversation.")]),
      // The root reports nothing, is nudged, and answers from the search.
      fauxAssistantMessage([fauxThinking("I have the answer.")]),
      fauxAssistantMessage([fauxText("Yes, you picked Postgres.")]),
    ]);
    try {
      const root = await harness.root(context);
      await root.configure(
        {
          model,
          tools: [searchHistoryTool],
          extensions: [historySearchExtension, conversationSearchExtension],
        },
        context,
      );
      const decision = await ask(root, "Let's decide on the database.");
      const recovered = await ask(root, "Did we pick postgres?");
      const [answer, nudge] = (
        await harness.commit((tx) => tx.scanEntries({ conversationId: root.id }, 2), context)
      ).items;
      expect(answer?.id).toBe(recovered.answer);
      expect(nudge !== undefined && isEmptyAnswerNudge(nudge)).toBe(true);

      await expect(searchFrom(harness, "carry on")).resolves.toEqual({
        truncated: false,
        matches: [],
      });
      await expect(searchFrom(harness, "picked")).resolves.toEqual({
        truncated: false,
        matches: [],
      });
      await expect(searchFrom(harness, "postgres")).resolves.toEqual({
        truncated: false,
        matches: [expect.objectContaining({ entryId: decision.answer, role: "assistant" })],
      });
    } finally {
      await harness.close(context);
    }
  });
});

it("finds in a bot's chat exactly what its chat draws, none of the turn it took for a group", async () => {
  const harness = await openHarness([
    fauxAssistantMessage([fauxText("Making the webhook for Ops.")]),
    fauxAssistantMessage([fauxText("The webhook is up.")]),
  ]);
  try {
    await harness.root(context);
    const chat = await harness.commit((tx) => createChat(tx), context);
    const bot = (await harness.conversation(chat.id, context))!;
    await bot.configure({ model }, context);
    // A group's message to the bot, as src/group.ts relays it, and the bot's answer for the group.
    await (
      await bot.submit(
        {
          type: "input",
          content: "[group Ops · id 9 · hop 1] kim:\nMake a webhook",
          entry: {
            kind: GROUP_RELAY_KIND,
            data: { group: 9, hop: 1, from: "kim", text: "Make a webhook" },
          },
        },
        context,
      )
    ).wait(context);
    // A host line inside the group's turn opens none of its own.
    await harness.commit(
      (tx) =>
        tx.appendEntry(bot.id, {
          kind: PERSON_INPUT_KIND,
          data: { author: "", text: "The webhook's server started.", images: [], at: 1 },
        }),
      context,
    );
    const own = await (
      await bot.submit(
        {
          type: "input",
          content: "[kim]\nIs the webhook up?",
          entry: { kind: PERSON_INPUT_KIND, data: { author: "kim", text: "Is the webhook up?" } },
        },
        context,
      )
    ).wait(context);
    if (own.status !== "done" || own.type !== "input") throw new Error("The chat did not answer");

    const found = await searchFrom(harness, "webhook");
    expect(found.matches.map(({ entryId }) => entryId)).toEqual([own.answer, own.entry]);

    // The chat, drawn from the same entries: what it shows with the term is what the search found.
    const entries = (
      await harness.commit((tx) => tx.scanEntries({ conversationId: bot.id }, 50), context)
    ).items.toReversed();
    const view = new ConversationTranscript(async () => ({ items: [] })).merge({
      conversation: { id: bot.id },
      entries,
      docs: {},
    } as unknown as ConversationView);
    const drawn = sessionReducer(initialSessionState, {
      type: "view",
      conversationId: bot.id,
      view,
    }).snapshots[bot.id]!.entries;
    expect(
      drawn
        .filter(({ text }) => text.toLowerCase().includes("webhook"))
        .map(({ id }) => id)
        .toReversed(),
    ).toEqual(found.matches.map(({ entryId }) => entryId));
  } finally {
    await harness.close(context);
  }
});

it("finds what was said in a chat a person started, and still skips an ownerless chat a task never owned", async () => {
  const harness = await openHarness([
    fauxAssistantMessage([fauxText("The quokka runs the deploy.")]),
    fauxAssistantMessage([fauxText("The wombat does not.")]),
  ]);
  try {
    const root = await harness.root(context);
    await root.configure({ model }, context);
    const chat = await harness.commit((tx) => createChat(tx), context);
    const conversation = await harness.conversation(chat.id, context);
    if (conversation === undefined) throw new Error("Chat is missing");
    await conversation.configure({ model }, context);
    const answered = await ask(conversation, "What runs the deploy?");

    // A leftover of an older version is ownerless too, and carries no chat document: it stays unsearched.
    const leftover = await harness.createConversation(
      { ownership: { kind: "ownerless" } },
      context,
    );
    await leftover.configure({ model }, context);
    await ask(leftover, "What does the wombat do?");

    await expect(searchFrom(harness, "quokka")).resolves.toEqual({
      truncated: false,
      matches: [
        {
          conversationId: chat.id,
          entryId: answered.answer,
          role: "assistant",
          snippet: "The quokka runs the deploy.",
          at: expect.any(Number),
        },
      ],
    });
    await expect(searchFrom(harness, "wombat")).resolves.toEqual({
      truncated: false,
      matches: [],
    });
  } finally {
    await harness.close(context);
  }
});
