import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createAgent } from "../src/chat.ts";
import { computerId } from "../src/workspaces.ts";
import { IDENTITY_HEADER } from "../src/auth.ts";
import { parseClientCommand, parseServerEventEnvelope, personInput } from "../src/protocol.ts";
import {
  MAX_VOICE_BYTES,
  MAX_VOICE_SECONDS,
  VOICE_EXTENSIONS,
  VOICE_REFUSALS,
  voiceType,
  type VoiceType,
} from "../src/voice-recording.ts";
import { createChat } from "../src/person-chat.ts";
import { transcriptRows } from "../src/client/transcript-rows.ts";
import {
  voiceNoteAdmission,
  NO_WORDS,
  type RecordedNote,
  type Transcriber,
  VOICE_MODEL,
  whisperTranscriber,
} from "../src/voice.ts";
import { voiceNoteRoute, type VoiceNoteSession } from "../src/voice-route.ts";
import { drain } from "./drain.ts";
import { MemorySandboxes } from "./memory-sandbox.ts";

const context = BACKGROUND_CONTEXT;
const model = { provider: "faux", modelId: "faux-1" } as const;
const COMPUTER = computerId("test");

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

/** A workspace with a chat, a computer in memory, and a transcriber that hears `words` and counts its calls. */
async function openWorkspace(words = "Remind me to call Ana at five.") {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage([fauxText("Will do.")])));
  const models = createModels();
  models.setProvider(faux.provider);
  const sandboxes = new MemorySandboxes();
  const agent = createAgent({
    mainModel: model,
    workerModel: model,
    sessionKey: "test",
    sandboxes: sandboxes.provider,
  });
  const harness = await Harness.open(new MemoryStorage(), { ...agent.options, models }, context);
  const chat = (await harness.conversation(
    await harness.commit(async (tx) => (await createChat(tx)).id, context),
    context,
  ))!;
  const heard: { audio: Uint8Array; type: VoiceType }[] = [];
  const transcribe: Transcriber = async (audio, type) => {
    heard.push({ audio, type });
    return { text: ` ${words} `, seconds: 4.4 };
  };
  const deps = { harness, conversation: chat, computer: sandboxes.provider(COMPUTER), transcribe };
  return { harness, chat, sandboxes, heard, deps, admit: voiceNoteAdmission() };
}

const note = (overrides: Partial<RecordedNote> = {}): RecordedNote => ({
  requestId: "voice-1",
  author: "ana",
  identity: "ana@example.com",
  audio: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]),
  type: "audio/webm",
  durationMs: 4_500,
  ...overrides,
});

describe("a voice note", () => {
  it("reaches the bot as the person's words, once, with the recording kept on the computer", async () => {
    const world = await openWorkspace();
    const first = await world.admit(world.deps, note(), context);
    // The app sends again when it did not hear the answer: the note is neither transcribed nor admitted twice.
    const again = await world.admit(world.deps, note(), context);
    await drain(world.harness);

    expect(first.ok && again.ok && first.submissionId === again.submissionId).toBe(true);
    expect(world.heard).toHaveLength(1);
    const page = await world.harness.commit(
      (tx) => tx.scanEntries({ conversationId: world.chat.id }, 50),
      context,
    );
    const entries = page.items.toReversed();
    const asked = entries.flatMap((entry) => entry.model ?? []).filter((m) => m.role === "user");
    expect(asked.map(textOf)).toHaveLength(1);
    const said = textOf(asked[0]!);
    const path = /on your computer at (\S+)\./u.exec(said)?.[1];
    expect(path).toMatch(/^voice\/\d+-[0-9a-f]{64}\.webm$/u);
    expect(said).toContain("[ana]\n[Voice note, 0:04;");
    expect(said.endsWith("\nRemind me to call Ana at five.")).toBe(true);
    expect(world.sandboxes.files.get(COMPUTER)?.get(`/home/user/${path}`)).toEqual(note().audio);

    // The transcript shows the person's words, marked as the voice note they were.
    const person = personInput(entries.find((entry) => personInput(entry) !== undefined));
    expect(person).toMatchObject({
      author: "ana",
      text: "Remind me to call Ana at five.",
      voice: { seconds: 4.4, path },
    });
    const [row] = transcriptRows(
      [
        {
          id: 1,
          conversationId: world.chat.id,
          kind: "app.person-input",
          role: "user",
          text: `[ana]\n${person!.text}`,
          voice: person!.voice!,
        },
      ],
      [],
      false,
      { now: 0, formatTimes: false },
    );
    expect(row?.voice).toEqual({ seconds: 4.4 });
    await world.harness.close(context);
  });

  it("joins overlapping retries before transcribing or storing the same note twice", async () => {
    const world = await openWorkspace();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deps = {
      ...world.deps,
      transcribe: async (audio: Uint8Array, type: VoiceType) => {
        started.resolve();
        await release.promise;
        return world.deps.transcribe(audio, type);
      },
    };
    try {
      const first = world.admit(deps, note(), context);
      await started.promise;
      const retry = world.admit(deps, note(), context);
      await world.harness.commit(() => undefined, context);
      release.resolve();
      const [accepted, replayed] = await Promise.all([first, retry]);
      expect(accepted.ok && replayed.ok && accepted.submissionId === replayed.submissionId).toBe(
        true,
      );
      expect(world.heard).toHaveLength(1);
      expect(world.sandboxes.files.get(COMPUTER)?.size).toBe(1);
    } finally {
      release.resolve();
      await world.harness.close(context);
    }
  });

  it("stores separate recordings for different conversations and request ids", async () => {
    const world = await openWorkspace();
    try {
      const other = (await world.harness.conversation(
        await world.harness.commit(async (tx) => (await createChat(tx)).id, context),
        context,
      ))!;
      const first = note({ requestId: "test/a", audio: new Uint8Array([1]) });
      const differentRequest = note({ requestId: "test?a", audio: new Uint8Array([2]) });
      const differentConversation = note({
        requestId: first.requestId,
        audio: new Uint8Array([3]),
      });
      await world.admit(world.deps, first, context);
      await world.admit(world.deps, differentRequest, context);
      await world.admit({ ...world.deps, conversation: other }, differentConversation, context);
      const kept = world.sandboxes.files.get(COMPUTER);
      expect(kept?.size).toBe(3);
      expect([...kept!.values()]).toEqual([
        first.audio,
        differentRequest.audio,
        differentConversation.audio,
      ]);
    } finally {
      await world.harness.close(context);
    }
  });

  it("is refused in plain words before it costs a transcription when it is empty, too large or too long", async () => {
    const world = await openWorkspace();
    const refused = await Promise.all([
      world.admit(world.deps, note({ requestId: "a", audio: new Uint8Array() }), context),
      world.admit(
        world.deps,
        note({ requestId: "b", audio: new Uint8Array(MAX_VOICE_BYTES + 1) }),
        context,
      ),
      world.admit(
        world.deps,
        note({ requestId: "c", durationMs: (MAX_VOICE_SECONDS + 2) * 1000 }),
        context,
      ),
      world.admit({ ...world.deps, transcribe: undefined }, note({ requestId: "d" }), context),
    ]);
    expect(refused).toEqual([
      { ok: false, error: VOICE_REFUSALS.empty },
      { ok: false, error: VOICE_REFUSALS.size },
      { ok: false, error: VOICE_REFUSALS.length },
      { ok: false, error: VOICE_REFUSALS.unavailable },
    ]);
    const failing = await world.admit(
      {
        ...world.deps,
        transcribe: async () => {
          throw new Error("AI unavailable");
        },
      },
      note({ requestId: "e" }),
      context,
    );
    expect(failing).toEqual({ ok: false, error: VOICE_REFUSALS.failed });
    expect(world.heard).toEqual([]);
    expect(world.sandboxes.files.get(COMPUTER)).toBeUndefined();
    await drain(world.harness);
    const page = await world.harness.commit(
      (tx) => tx.scanEntries({ conversationId: world.chat.id }, 50),
      context,
    );
    expect(page.items).toEqual([]);
    await world.harness.close(context);
  });

  it("says so when nothing was heard", async () => {
    const world = await openWorkspace("   ");
    await world.admit(world.deps, note(), context);
    await drain(world.harness);
    const page = await world.harness.commit(
      (tx) => tx.scanEntries({ conversationId: world.chat.id }, 50),
      context,
    );
    const person = page.items.map((entry) => personInput(entry)).find(Boolean);
    expect(person?.text).toBe(NO_WORDS);
    await world.harness.close(context);
  });

  it("is transcribed by Workers AI's Whisper large-v3-turbo, as base64, with silence dropped", async () => {
    const runs: { model: string; input: Record<string, unknown> }[] = [];
    const ai = {
      run: async (model: string, input: Record<string, unknown>) => {
        runs.push({ model, input });
        return { text: "Hello there.", transcription_info: { duration: 1.5 } };
      },
    } as unknown as Ai;
    const heard = await whisperTranscriber(ai)(new Uint8Array([104, 105]), "audio/webm");
    expect(heard).toEqual({ text: "Hello there.", seconds: 1.5 });
    expect(runs).toEqual([
      {
        model: VOICE_MODEL,
        input: { audio: "aGk=", task: "transcribe", vad_filter: true },
      },
    ]);
    expect(VOICE_MODEL).toBe("@cf/openai/whisper-large-v3-turbo");
  });
});

it("preserves the saved extensions for each accepted media type", () => {
  const accepted = {
    "audio/webm": "webm",
    "audio/ogg": "ogg",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/aac": "aac",
    "audio/mpeg": "mp3",
    "audio/wav": "wav",
  };
  expect(VOICE_EXTENSIONS).toEqual(accepted);
  expect(
    Object.keys(accepted).map((type) => voiceType(` ${type.toUpperCase()} ;codec=known`)),
  ).toEqual(Object.keys(accepted));
  expect(["application/ogg", "constructor", "", null].map((type) => voiceType(type))).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

describe("the voice note route", () => {
  const session = () => {
    const calls: { conversationId: number; note: RecordedNote }[] = [];
    const port: VoiceNoteSession = {
      voiceNote: async (conversationId, note) => {
        calls.push({ conversationId, note });
        return { ok: true, submissionId: 7 as never };
      },
    };
    return { calls, port };
  };
  const post = (query: string, body: BodyInit | null, headers: Record<string, string>) =>
    new Request(`https://example.com/api/voice-notes?${query}`, { method: "POST", body, headers });
  const query = "conversationId=3&requestId=v1&durationMs=4200&username=Ana";

  it("hands the session the recording, who sent it and how long it is", async () => {
    const { calls, port } = session();
    const response = await voiceNoteRoute(
      post(query, new Uint8Array([1, 2, 3]), {
        "Content-Type": "audio/webm;codecs=opus",
        [IDENTITY_HEADER]: "not-ana@example.com",
      }),
      port,
      { author: "Guest", identity: "ana@example.com" },
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        conversationId: 3,
        note: {
          requestId: "v1",
          author: "Ana",
          identity: "ana@example.com",
          audio: new Uint8Array([1, 2, 3]),
          type: "audio/webm",
          durationMs: 4200,
        },
      },
    ]);
  });

  const uploadWithId = (id: string) =>
    post(`conversationId=3&requestId=${encodeURIComponent(id)}`, new Uint8Array([1]), {
      "Content-Type": "audio/webm",
    });
  const commandWithId = (requestId: string) =>
    JSON.stringify({ type: "conversation.create", requestId });

  it("accepts the largest client request id over both HTTP and the socket", async () => {
    const { calls, port } = session();
    const requestId = "x".repeat(256);
    expect((await voiceNoteRoute(uploadWithId(requestId), port, { author: "Guest" })).status).toBe(
      200,
    );
    expect(calls.map(({ note }) => note.requestId)).toEqual([requestId]);
    expect(parseClientCommand(commandWithId(requestId))).toMatchObject({ requestId });
  });

  it.each([
    ["", "non-empty string"],
    ["x".repeat(257), "at most 256 characters"],
    ["trigger:host-delivery", "may not contain a colon"],
  ])(
    "rejects the client request id %s over both HTTP and the socket",
    async (requestId, reason) => {
      const { calls, port } = session();
      const response = await voiceNoteRoute(uploadWithId(requestId), port, { author: "Guest" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        ok: false,
        error: "requestId must be a short id without a colon",
      });
      expect(calls).toEqual([]);
      expect(() => parseClientCommand(commandWithId(requestId))).toThrow(reason);
    },
  );

  it("preserves a reserved host request id in a server receipt", () => {
    const receipt = {
      type: "command.result",
      command: "conversation.create",
      requestId: "trigger:host-delivery",
      ok: true,
      conversationId: 3,
    };
    expect(parseServerEventEnvelope(JSON.stringify(receipt))).toEqual(receipt);
  });

  it("cancels an upload that crosses the limit across chunks before contacting the session", async () => {
    const { calls, port } = session();
    const chunks = [new Uint8Array(MAX_VOICE_BYTES), new Uint8Array([1])];
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk !== undefined) controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await voiceNoteRoute(
      post(query, stream, { "Content-Type": "audio/mp4" }),
      port,
      { author: "Guest" },
    );
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(calls).toEqual([]);
  });

  it("refuses what is not a voice note before the session hears of it", async () => {
    const { calls, port } = session();
    const big = new Uint8Array(MAX_VOICE_BYTES + 1);
    // A body whose declared length says nothing is still cut off at the bound as it is read.
    const unannounced = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big);
        controller.close();
      },
    });
    const cases: [Request, number][] = [
      [post(query, new Uint8Array([1]), { "Content-Type": "image/png" }), 415],
      [post(query, big, { "Content-Type": "audio/mp4" }), 413],
      [post(query, unannounced, { "Content-Type": "audio/mp4" }), 413],
      [
        post("conversationId=0&requestId=v1", new Uint8Array([1]), { "Content-Type": "audio/mp4" }),
        400,
      ],
      [
        post("conversationId=3&requestId=a:b", new Uint8Array([1]), {
          "Content-Type": "audio/mp4",
        }),
        400,
      ],
      [new Request("https://example.com/api/voice-notes", { method: "GET" }), 405],
    ];
    for (const [request, status] of cases) {
      const response = await voiceNoteRoute(request, port, { author: "Guest" });
      expect(response.status).toBe(status);
    }
    expect(calls).toEqual([]);
  });
});
