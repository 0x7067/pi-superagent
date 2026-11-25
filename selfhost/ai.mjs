// The Workers AI binding on a machine of your own (docs/operations.md, "Self-host"): the agent's `AI` is a service
// binding to this Worker, whose `run()` answers as Workers AI's does for the one model the agent uses, Whisper
// (src/voice.ts), from a Whisper server on the machine (whisper.cpp's `whisper-server`, selfhost/compose.yml).
import { WorkerEntrypoint } from "cloudflare:workers";

const WHISPER = "@cf/openai/whisper-large-v3-turbo";

export default class extends WorkerEntrypoint {
  /** Workers AI's `run(model, inputs)`: `inputs.audio` is base64, the answer `{ text, transcription_info }`. */
  async run(model, inputs) {
    if (model !== WHISPER) throw new Error(`${model} has no local form here; only ${WHISPER} does`);
    const audio = Uint8Array.from(atob(inputs.audio), (character) => character.charCodeAt(0));
    const form = new FormData();
    form.append("file", new Blob([audio]), "voice");
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    const response = await fetch(`${this.env.WHISPER_URL}/inference`, {
      method: "POST",
      body: form,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Whisper answered ${response.status}: ${body.slice(0, 200)}`);
    const { text, duration, error } = JSON.parse(body);
    if (typeof text !== "string")
      throw new Error(`Whisper answered no text: ${error ?? body.slice(0, 200)}`);
    return {
      // whisper.cpp ends each segment with a line break; Workers AI joins them with spaces.
      text: text.replace(/\s*\n\s*/gu, " ").trim(),
      ...(typeof duration === "number" ? { transcription_info: { duration } } : {}),
    };
  }
}
