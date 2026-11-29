import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  defineDocFamily,
  Harness,
  type JsonObject,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { clearDraft, DRAFT_KIND, readDraft, writeDraft } from "../src/drafts.ts";
import type { Draft } from "../src/draft.ts";
import { parseClientCommand, parseServerEventEnvelope } from "../src/protocol.ts";

const context = BACKGROUND_CONTEXT;

/** A session with nothing in it, so a draft is the only thing these cases write. */
const session = async () => {
  const models = createModels();
  const agent = createAgent({ mainModel: { provider: "faux", modelId: "faux-1" } });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  await harness.root(context);
  return harness;
};

const draft = (text: string, over: Partial<Draft> = {}): Draft => ({
  text,
  quoteAuthor: "",
  quoteText: "",
  conversationId: 0,
  images: [],
  ...over,
});

describe("the draft a person leaves", () => {
  it("comes back to the person who wrote it and to nobody else", async () => {
    const harness = await session();
    try {
      await harness.commit(
        (tx) => writeDraft(tx, "kim", draft("Half a thought", { conversationId: 7 })),
        context,
      );

      expect(await readDraft(harness, "kim", context)).toEqual(
        draft("Half a thought", { conversationId: 7 }),
      );
      // Another person's composer is theirs: the session holds no shared draft.
      expect(await readDraft(harness, "ana", context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("keeps the quote and the image references, and reads back as the same draft", async () => {
    const harness = await session();
    try {
      const written = draft("I'll add the cleanup step.", {
        quoteAuthor: "Agent",
        quoteText: "The export ran out of room",
        conversationId: 3,
        images: [{ path: "/data/uploads/one.png", type: "image/png", name: "one.png", bytes: 12 }],
      });
      await harness.commit((tx) => writeDraft(tx, "kim", written), context);
      expect(await readDraft(harness, "kim", context)).toEqual(written);
    } finally {
      await harness.close(context);
    }
  });

  it("leaves nothing behind when it is cleared, and an emptied composer is a clear", async () => {
    const harness = await session();
    try {
      await harness.commit((tx) => writeDraft(tx, "kim", draft("Send me, not save me")), context);
      await harness.commit((tx) => clearDraft(tx, "kim"), context);
      expect(await readDraft(harness, "kim", context)).toBeUndefined();

      await harness.commit((tx) => writeDraft(tx, "kim", draft("typed")), context);
      await harness.commit((tx) => writeDraft(tx, "kim", draft("")), context);
      expect(await readDraft(harness, "kim", context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("clears only the conversation the client finished composing in", async () => {
    const harness = await session();
    try {
      const saved = draft("Keep the draft in its chat", { conversationId: 7 });
      await harness.commit((tx) => writeDraft(tx, "kim", saved), context);
      await harness.commit((tx) => clearDraft(tx, "kim", 8), context);
      expect(await readDraft(harness, "kim", context)).toEqual(saved);
      await harness.commit((tx) => clearDraft(tx, "kim", 7), context);
      expect(await readDraft(harness, "kim", context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("lets a scoped clear remove a legacy draft without a conversation", async () => {
    const harness = await session();
    try {
      await harness.commit((tx) => writeDraft(tx, "kim", draft("An older draft")), context);
      await harness.commit((tx) => clearDraft(tx, "kim", 7), context);
      expect(await readDraft(harness, "kim", context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("restores usable parts of stored drafts and omits a draft with no usable content", async () => {
    const storedDraft = defineDocFamily<JsonObject, null>({
      kind: DRAFT_KIND,
      family: true,
      version: 1,
      scope: "session",
      initial: () => ({}),
      checkpointWhen: () => false,
    });
    const harness = await session();
    try {
      const image = { path: "/data/one.png", type: "image/png", name: "one.png", bytes: 12 };
      await harness.commit(async (tx) => {
        Object.assign(await tx.doc(storedDraft, "kim", null), {
          text: "Kept words",
          quoteAuthor: 9,
          conversationId: "7",
          images: [{ path: "missing fields" }, image],
        });
        Object.assign(await tx.doc(storedDraft, "ana", null), {
          text: 9,
          images: [{ path: "missing fields" }],
        });
      }, context);
      expect(await readDraft(harness, "kim", context)).toEqual(
        draft("Kept words", { images: [image] }),
      );
      expect(await readDraft(harness, "ana", context)).toBeUndefined();
    } finally {
      await harness.close(context);
    }
  });

  it("uses a new family so old display-name records cannot be mistaken for private drafts", () => {
    expect(DRAFT_KIND).toBe("app.draft.person");
  });
});

describe("drafts crossing the socket", () => {
  it("restores the readable parts of a saved draft and refuses an invalid new save", () => {
    const image = {
      path: "app:/uploads/image.png",
      type: "image/png",
      name: "image.png",
      bytes: 12,
    };
    const stored = {
      text: "Still writing",
      quoteAuthor: 9,
      images: [{ path: "missing fields" }, image],
    };

    expect(
      parseServerEventEnvelope(
        JSON.stringify({ type: "session.snapshot", session: { conversations: [], draft: stored } }),
      ),
    ).toMatchObject({
      session: { draft: draft("Still writing", { images: [image] }) },
    });

    expect(() =>
      parseClientCommand(JSON.stringify({ type: "draft.save", requestId: "save", draft: stored })),
    ).toThrow("draft.images must name their files");

    expect(
      parseClientCommand(
        JSON.stringify({ type: "draft.save", requestId: "save", draft: { images: [image] } }),
      ),
    ).toMatchObject({ draft: draft("", { images: [image] }) });
  });
});
