/**
 * A voice note a person records in the app: the recording goes to the Worker over HTTP (a socket frame is no file
 * host), Workers AI transcribes it, and the bot receives the transcript as the person's message, with the recording
 * kept on the workspace's computer. Five minutes is a message, not a meeting; the bytes bound holds five minutes of
 * any codec a browser or phone records speech in (Opus near 32 kb/s, AAC near 64 kb/s) with room to spare.
 */
export const MAX_VOICE_SECONDS = 300;
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;
/** The content types accepted by the transcriber and the extensions used to retain their recordings. */
export const VOICE_EXTENSIONS = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
} as const;
export type VoiceType = keyof typeof VOICE_EXTENSIONS;

function isVoiceType(type: string): type is VoiceType {
  return Object.hasOwn(VOICE_EXTENSIONS, type);
}

/** The media type of a recording, without its parameters (`audio/webm;codecs=opus` is `audio/webm`), or undefined. */
export function voiceType(contentType: string | null | undefined): VoiceType | undefined {
  const bare = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return isVoiceType(bare) ? bare : undefined;
}

/** Why a voice note cannot be sent, in a person's words: the server's refusal is the one the app shows. */
export const VOICE_REFUSALS = {
  type: "That recording is not audio the transcriber takes.",
  size: `A voice note can be at most ${MAX_VOICE_BYTES / (1024 * 1024)} MB.`,
  length: `A voice note can be at most ${MAX_VOICE_SECONDS / 60} minutes long.`,
  empty: "That recording is empty.",
  unavailable: "Voice notes are not set up for this workspace.",
  failed: "The voice note could not be transcribed. Try again, or type the message.",
} as const;

/** A voice note's length as the transcript shows it: 0:42, 4:05. */
export const voiceLength = (seconds: number): string => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
