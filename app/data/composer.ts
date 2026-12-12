import { decodeBase64, encodeBase64 } from "../shared/base64.ts";
import type { Result, Sources, Storage } from "../app.contract.d.ts";
import {
  disconnected,
  type Acknowledgement,
  type SendCommand,
  type SocketReceipt,
} from "../shared/client/command-acknowledgements.ts";
import { restoredDraft } from "../shared/client/stopped-draft.ts";
import type { RetriableCommand } from "../shared/client/command-outbox.ts";
import { quotedReply } from "../shared/client/quote.ts";
import { MAX_PROMPT_CHARACTERS, type ClientCommand, type ServerEvent } from "../shared/protocol.ts";
import {
  MAX_VOICE_BYTES,
  MAX_VOICE_SECONDS,
  VOICE_REFUSALS,
  voiceType,
} from "../shared/voice-recording.ts";
import { authorized, objectOf, origin, scopeApi } from "./http.ts";
import { textOf } from "../shared/record.ts";
import {
  IMAGE_REFUSALS,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_IMAGE_BYTES,
  pickerImageType,
  type PromptImage,
} from "../shared/image.ts";

type ComposerSession = {
  readonly submit: (
    message: Omit<RetriableCommand, "type" | "requestId">,
  ) => Promise<Acknowledgement>;
  readonly unsent?: Extract<ServerEvent, { type: "conversation.unsent" }>;
  readonly stop: (
    conversationId: number,
    taskId: number,
  ) => Promise<SocketReceipt<"conversation.stop">>;
  readonly isSubmitting: () => boolean;
  readonly reportError: (message: string) => void;
};

const UPLOADS = "app:/data/uploads";

const extensionOf = (type: string): string => {
  if (type === "image/png") return ".png";
  if (type === "image/gif") return ".gif";
  if (type === "image/webp") return ".webp";
  return ".jpg";
};

/** Pictures from waiting messages, written where a draft's images live, so Stop can put them back on the composer. */
type RestoredShot = { path: string; type: string; name: string; bytes: number };

const restoredShots = async (
  storage: Storage,
  images: readonly { readonly type: string; readonly data: string }[],
): Promise<RestoredShot[]> => {
  const shots: RestoredShot[] = [];
  if (images.length === 0) return shots;
  await storage.fs.mkdir(UPLOADS).catch(() => undefined);
  for (const [index, image] of images.entries()) {
    try {
      const bytes = decodeBase64(image.data);
      const path = `${UPLOADS}/${crypto.randomUUID()}${extensionOf(image.type)}`;
      await storage.fs.writeFile(path, bytes);
      shots.push({
        path,
        type: image.type,
        name: `image-${index + 1}${extensionOf(image.type)}`,
        bytes: bytes.length,
      });
    } catch {
      // A picture that cannot be stored is left out; the words still come back.
    }
  }
  return shots;
};

export const composerLimits = {
  promptCharacterLimit: MAX_PROMPT_CHARACTERS,
  voiceDurationLimitMs: MAX_VOICE_SECONDS * 1000,
};

export const composerSources = (commands: {
  session: (scope: string) => ComposerSession | undefined;
  send: (scope: string, command: SendCommand) => Acknowledgement;
  presence: (scope: string, command: Extract<ClientCommand, { type: "presence.typing" }>) => void;
}): Pick<
  Sources,
  | "submitPrompt"
  | "stopTurn"
  | "restoreUnsent"
  | "sendVoiceNote"
  | "saveDraft"
  | "clearDraft"
  | "setTyping"
> => ({
  submitPrompt: async (
    [id, conversationId, content, shots, quoteAuthor, quoteText],
    _store,
    storage,
  ) => {
    const session = commands.session(id);
    if (session === undefined) return disconnected();
    const refuse = (message: string): Result<"submitPrompt"> => {
      session.reportError(message);
      return { ok: false, error: message };
    };
    if (content.trim().length === 0 && shots.length === 0)
      return refuse("A message must contain text or an image");
    // A quoted reply is one message: the marked quote opens the person's words, so the entry, its queue and the agent's
    // turn carry it with them and it needs no store of its own.
    const prompt =
      quoteAuthor === "" || quoteText === ""
        ? content
        : quotedReply({ author: quoteAuthor, text: quoteText }, content);
    if (prompt.length > MAX_PROMPT_CHARACTERS)
      return refuse(`A prompt cannot exceed ${MAX_PROMPT_CHARACTERS.toLocaleString()} characters`);
    if (shots.length > MAX_IMAGES_PER_MESSAGE) return refuse(IMAGE_REFUSALS.count);
    const images: PromptImage[] = [];
    let total = 0;
    for (const shot of shots) {
      const kind = pickerImageType(shot.type);
      if (kind === undefined) return refuse(IMAGE_REFUSALS.type);
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await storage.fs.readFile(shot.path));
      } catch {
        return refuse("That image could not be read.");
      }
      if (bytes.length > MAX_IMAGE_BYTES) return refuse(IMAGE_REFUSALS.size);
      total += bytes.length;
      if (total > MAX_MESSAGE_IMAGE_BYTES) return refuse(IMAGE_REFUSALS.total);
      images.push({ type: kind, data: encodeBase64(bytes) });
    }
    if (session.isSubmitting())
      return { ok: false, error: "A prompt submission is already pending" };
    return session.submit({
      conversationId,
      content: prompt,
      ...(images.length === 0 ? {} : { images }),
    });
  },
  /**
   * Sends a recorded voice note: the file goes from disk as the request's body, never through JavaScript, to the
   * Worker, which transcribes it and admits the transcript as the person's message. Its request id is made here once,
   * so the Worker admits it once. The answer is the Worker's own words when it refuses.
   */
  sendVoiceNote: async ([
    ,
    token,
    scope,
    conversationId,
    username,
    path,
    mimeType,
    duration,
    size,
  ]) => {
    const type = voiceType(mimeType);
    if (type === undefined) return { ok: false, error: VOICE_REFUSALS.type };
    // Refused here rather than after an upload the Worker would refuse anyway.
    if (size > MAX_VOICE_BYTES) return { ok: false, error: VOICE_REFUSALS.size };
    const query = new URLSearchParams({
      conversationId: String(conversationId),
      requestId: crypto.randomUUID(),
      durationMs: String(Math.max(0, Math.round(duration))),
      username,
    });
    try {
      const request = {
        method: "POST",
        headers: { ...authorized(token), "Content-Type": type },
        redirect: "error",
        exactBodyFrom: path,
      } satisfies RequestInit & { exactBodyFrom: string };
      const response = await fetch(
        `${origin}${scopeApi(scope)}/voice-notes?${query.toString()}`,
        request,
      );
      const body: unknown = await response.json().catch(() => null);
      const error = textOf(objectOf(body).error);
      if (response.status === 413) return { ok: false, error: VOICE_REFUSALS.size };
      return response.ok
        ? { ok: true, error: "" }
        : { ok: false, error: error || VOICE_REFUSALS.failed };
    } catch {
      return { ok: false, error: "The voice note was not sent: the connection failed." };
    }
  },
  stopTurn: async ([id, conversationId, taskId]) => {
    const session = commands.session(id);
    if (!session) return disconnected();
    const result = await session.stop(conversationId, taskId);
    if (!result.ok) session.reportError(result.error.message);
    return { ok: result.ok, error: result.ok ? "" : result.error.message };
  },
  restoreUnsent: async ([scope, conversationId, submission], _store, storage) => {
    const item = commands.session(scope)?.unsent;
    const empty = {
      scope,
      conversationId,
      submission,
      ok: false,
      error: "",
      text: "",
      quoteAuthor: "",
      quoteText: "",
      shots: [],
    };
    if (item?.conversationId !== conversationId || item.message?.id !== submission) return empty;
    const draft = restoredDraft([item.message]);
    const shots = await restoredShots(storage, draft.images);
    if (shots.length !== draft.images.length)
      return {
        ...empty,
        error: "Could not restore the attachment. Reopen this chat to try again.",
      };
    return {
      ...empty,
      ok: true,
      text: draft.text,
      quoteAuthor: draft.quoteAuthor,
      quoteText: draft.quoteText,
      shots,
    };
  },
  /**
   * What the person is writing, kept on the session so a reload, another device or tomorrow finds it. The answer says
   * only that the frame left: the draft itself comes back in that person's own snapshot.
   */
  saveDraft: ([id, conversationId, text, quoteAuthor, quoteText, shots, key, recovered]) => ({
    ok: commands.send(id, {
      type: "draft.save",
      ...(recovered ? { recovered } : {}),
      draft: {
        text,
        quoteAuthor,
        quoteText,
        conversationId,
        images: shots.map(({ path, type, name, bytes }) => ({ path, type, name, bytes })),
      },
    }).ok,
    key,
  }),
  clearDraft: ([id, conversationId]) => commands.send(id, { type: "draft.clear", conversationId }),
  setTyping: ([id, conversationId, typing]) => {
    commands.presence(id, { type: "presence.typing", conversationId, typing });
    return { ok: true, error: "" };
  },
});
