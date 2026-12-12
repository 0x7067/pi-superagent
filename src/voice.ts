import { encodeBase64 } from "./base64.ts";
import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, SubmissionId } from "@earendil-works/pi-durable";
import {
  MAX_VOICE_BYTES,
  MAX_VOICE_SECONDS,
  VOICE_EXTENSIONS,
  VOICE_REFUSALS,
  type VoiceType,
  voiceLength,
} from "./voice-recording.ts";
import { PERSON_INPUT_KIND } from "./protocol.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import { admitHumanInput } from "./human-input.ts";
import { reportError } from "./worker-log.ts";
import { sha256Hex } from "./crypto.ts";
import { KeyedSerialQueue } from "./serial.ts";

/**
 * Workers AI's Whisper large-v3-turbo, the current Whisper model of its speech-to-text list
 * (https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/): $0.0005 per audio minute, 46.63
 * neurons a minute (https://developers.cloudflare.com/workers-ai/platform/pricing/). `whisper-tiny-en` is deprecated,
 * and the older `@cf/openai/whisper` takes fewer options.
 */
export const VOICE_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** Where a voice note's recording is kept on the workspace's computer, relative to its home directory. */
export const VOICE_DIRECTORY = "voice";

/** Turns a recording into words. The session's is Workers AI; tests give a stand-in. */
export type Transcriber = (
  audio: Uint8Array,
  type: VoiceType,
) => Promise<{ readonly text: string; readonly seconds?: number }>;

/** The Workers AI binding as the session's transcriber. Every call costs: see `VOICE_MODEL`. */
export const whisperTranscriber =
  (ai: Ai): Transcriber =>
  async (audio) => {
    const result = await ai.run(VOICE_MODEL, {
      audio: encodeBase64(audio),
      task: "transcribe",
      // Silence at either end of a note is dropped before it is read, which is also what keeps Whisper from
      // hallucinating words into it.
      vad_filter: true,
    });
    return {
      text: result.text,
      ...(result.transcription_info?.duration === undefined
        ? {}
        : { seconds: result.transcription_info.duration }),
    };
  };

/** A recording a person sent, as the route hands it on. */
export type RecordedNote = {
  readonly requestId: string;
  readonly author: string;
  readonly identity?: string;
  readonly audio: Uint8Array;
  readonly type: VoiceType;
  /** What the recorder measured, in milliseconds; the transcriber's own measure wins when it has one. */
  readonly durationMs: number;
};

export type VoiceNoteResult =
  | { readonly ok: true; readonly submissionId: SubmissionId; readonly text?: string }
  | { readonly ok: false; readonly error: string };

/** What is wrong with a recording before it costs a transcription, in a person's words; undefined when nothing is. */
export function voiceNoteProblem(
  note: Pick<RecordedNote, "audio" | "durationMs">,
): string | undefined {
  if (note.audio.byteLength === 0) return VOICE_REFUSALS.empty;
  if (note.audio.byteLength > MAX_VOICE_BYTES) return VOICE_REFUSALS.size;
  // A second of grace: a recorder stopped at the bound reports a few milliseconds over it.
  if (!(note.durationMs >= 0) || note.durationMs > (MAX_VOICE_SECONDS + 1) * 1000)
    return VOICE_REFUSALS.length;
  return undefined;
}

/** A note the transcriber heard nothing in still arrives, saying so, so the person learns it did. */
export const NO_WORDS = "(no words were heard)";

/** What the bot reads of a voice note: who spoke, that it was a voice note, where the recording is, and the words. */
export const voiceNoteContent = (author: string, seconds: number, path: string, text: string) =>
  `[${author}]\n[Voice note, ${voiceLength(seconds)}; the recording is on your computer at ${path}. ` +
  `What it says, transcribed:]\n${text}`;

/** One workspace's in-flight uploads, keyed by the same conversation and request as the stored receipt. */
export function voiceNoteAdmission() {
  const uploads = new KeyedSerialQueue<string>();
  return (deps: Parameters<typeof admitVoiceNote>[0], note: RecordedNote, context: Context) =>
    uploads.run(`${deps.conversation.id}:${note.requestId}`, () =>
      admitVoiceNote(deps, note, context),
    );
}

/**
 * Admits a voice note as the person's message: the recording is transcribed once, kept on the workspace's computer,
 * and admitted under the request id the app gave it, so a retried upload neither transcribes nor lands twice. The
 * transcript shows the person's words with the note's length; the bot reads them with where the recording is.
 */
async function admitVoiceNote(
  deps: {
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly computer: SandboxPort | undefined;
    readonly transcribe: Transcriber | undefined;
  },
  note: RecordedNote,
  context: Context,
): Promise<VoiceNoteResult> {
  const { harness, conversation } = deps;
  const known = await harness.commit(
    (tx) => tx.submissionByRequest(conversation.id, note.requestId),
    context,
  );
  if (known !== undefined) return { ok: true, submissionId: known.id };
  const problem = voiceNoteProblem(note);
  if (problem !== undefined) return { ok: false, error: problem };
  if (deps.transcribe === undefined) return { ok: false, error: VOICE_REFUSALS.unavailable };
  let heard: Awaited<ReturnType<Transcriber>>;
  try {
    heard = await deps.transcribe(note.audio, note.type);
  } catch (error) {
    reportError("Transcribing a voice note failed", error);
    return { ok: false, error: VOICE_REFUSALS.failed };
  }
  const seconds = heard.seconds ?? note.durationMs / 1000;
  const text = heard.text.trim() || NO_WORDS;
  const at = Date.now();
  const path = `${VOICE_DIRECTORY}/${conversation.id}-${await sha256Hex(note.requestId)}.${VOICE_EXTENSIONS[note.type]}`;
  // Without a computer the words still arrive: the recording is what is lost, and the bot is told where it is not.
  const kept =
    deps.computer === undefined
      ? "nowhere: this workspace has no computer"
      : (await deps.computer.write(`${deps.computer.root}/${path}`, note.audio), path);
  const { id: submissionId, fresh } = await admitHumanInput(
    harness,
    conversation,
    {
      content: voiceNoteContent(note.author, seconds, kept, text),
      requestId: note.requestId,
      entry: {
        kind: PERSON_INPUT_KIND,
        data: { author: note.author, text, images: [], at, voice: { seconds, path: kept } },
      },
    },
    note.identity,
    context,
    note.author,
    note.identity && note.identity !== "admin token"
      ? encodeURIComponent(note.identity)
      : undefined,
  );
  return { ok: true, submissionId, ...(fresh ? { text } : {}) };
}
