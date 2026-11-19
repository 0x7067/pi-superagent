import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, InboxDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { queuedInputs, PERSON_INPUT_KIND, promptContent } from "../src/protocol.ts";
import { PNG_IMAGE } from "./images.ts";

const context = BACKGROUND_CONTEXT;

describe("queued prompts", () => {
  it("keeps the person's attributed message and image while worker instructions wait in the inbox", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const faux = fauxProvider();
    faux.setResponses([
      async () => {
        entered.resolve();
        await release.promise;
        return fauxAssistantMessage([fauxText("First answer")]);
      },
      fauxAssistantMessage([fauxText("Second answer")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry: createRegistry() },
      context,
    );
    try {
      const root = await harness.root(context);
      await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, context);
      const first = await root.submit({ type: "input", content: "First" }, context);
      await entered.promise;
      const images = [{ type: "image/png" as const, data: PNG_IMAGE }];
      const second = await root.submit(
        {
          type: "input",
          content: promptContent("PRIVATE WORKER INSTRUCTIONS", images),
          whenBusy: "followUp",
          entry: { kind: PERSON_INPUT_KIND, data: { author: "lena", text: "Please look", images } },
        },
        context,
      );
      expect(queuedInputs(await harness.snapshot(InboxDoc, root.id, context))).toEqual([
        { submissionId: second.id, mode: "followUp", text: "[lena]\nPlease look", images },
      ]);
      release.resolve();
      await first.wait(context);
      await second.wait(context);
    } finally {
      release.resolve();
      await harness.close(context);
    }
  });

  it("queues input submitted during a running turn and answers it afterwards", async () => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const slowFirst: FauxResponseStep = async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      return fauxAssistantMessage([fauxText("First answer.")]);
    };
    const faux = fauxProvider();
    faux.setResponses([slowFirst, fauxAssistantMessage([fauxText("Second answer.")])]);
    const models = createModels();
    models.setProvider(faux.provider);
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry: createRegistry() },
      context,
    );

    try {
      const root = await harness.root(context);
      await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, context);
      const first = await root.submit(
        { type: "input", content: "First question", whenBusy: "followUp" },
        context,
      );
      await firstStarted.promise;

      const second = await root.submit(
        { type: "input", content: "Second question", whenBusy: "followUp" },
        context,
      );
      expect(queuedInputs(await harness.snapshot(InboxDoc, root.id, context))).toEqual([
        { submissionId: second.id, mode: "followUp", text: "Second question", images: [] },
      ]);

      releaseFirst.resolve();
      await expect(first.wait(context)).resolves.toMatchObject({ status: "done" });
      await expect(second.wait(context)).resolves.toMatchObject({ status: "done" });
      expect(queuedInputs(await harness.snapshot(InboxDoc, root.id, context))).toEqual([]);
    } finally {
      releaseFirst.resolve();
      await harness.close(context);
    }
  });
});
