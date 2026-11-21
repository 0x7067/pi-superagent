import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { admitPrompt } from "./prompt-identity.ts";
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_MESSAGE_IMAGE_BYTES,
  PERSON_INPUT_KIND,
  type PromptImage,
  promptContent,
} from "./protocol.ts";
import type { SandboxPort } from "./sandbox/port.ts";
import type {
  Demonstration,
  DemonstrationFrame,
  DemonstrationStep,
  StepTarget,
} from "./sandbox/browser-record.ts";

/**
 * Teach a task by demonstration (ADR 0001; Grok Bot's "Teach a task"): a person records what they do in the workspace's
 * browser, and when they stop, the recording reaches a bot as their message: what they said the task is for, the
 * steps the browser saw, and a few pictures. The bot drafts a skill from it, shows the draft, and saves it with
 * `save_skill` once the person approves it. The whole recording, every step and picture, is kept on the workspace's
 * computer for the bot to read again.
 */

/** Where a demonstration's files are kept on the computer, under its home. */
export const DEMONSTRATIONS_DIRECTORY = "demonstrations";

/** What a person says the demonstration is for, at most. */
export const MAX_DEMONSTRATION_DESCRIPTION = 1_000;

export type DemonstrationInput = {
  readonly author: string;
  readonly identity?: string;
  /** What the person said the task is for. */
  readonly description: string;
  readonly demonstration: Demonstration;
};

export type DemonstrationResult =
  | {
      readonly ok: true;
      readonly conversationId: number;
      readonly steps: number;
      /**
       * The person's message as their chat shows it, for a new demonstration: it names a chat it starts, as a typed
       * first message does. A replay of one already admitted carries none.
       */
      readonly text?: string;
    }
  | { readonly ok: false; readonly error: string };

const clock = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * The words of the pages a demonstration passed through are the pages', not the person's: a page names its own
 * elements, and its script can report any step it likes through the recorder's binding. So each step stays one line of
 * the person's message: what a page wrote is quoted, an address is one only when it parses as http(s), and a word that
 * names a kind of element or a key is used only when it is one.
 */
const quoted = (words: string): string => JSON.stringify(words);
const WORD = /^[A-Za-z][A-Za-z0-9-]{0,29}$/u;
const KEY = /^[A-Za-z0-9+]{1,20}$/u;

/** An address a page gave, as http(s) writes it, or undefined for anything else. */
const address = (href: string | undefined): string | undefined => {
  if (href === undefined) return undefined;
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
};

const what = (target: StepTarget): string => {
  const tag = WORD.test(target.tag) ? target.tag.toLowerCase() : "element";
  const kind =
    target.role !== undefined && WORD.test(target.role)
      ? target.role
      : tag === "a"
        ? "link"
        : tag === "input" || tag === "textarea" || tag === "select"
          ? "field"
          : tag;
  const named = target.label ?? target.name ?? target.id;
  return named === undefined ? kind : `${kind} ${quoted(named)}`;
};

/** One step as the bot reads it, on one line: when, and what the person did. */
export function describeStep(step: DemonstrationStep, startedAt: number): string {
  const at = clock(step.at - startedAt);
  switch (step.kind) {
    case "page": {
      const url = address(step.url) ?? quoted(step.url);
      return `${at} reached ${url}${step.title === "" ? "" : ` (${quoted(step.title)})`}`;
    }
    case "click": {
      const href = address(step.target.href);
      return `${at} clicked ${what(step.target)}${href === undefined ? "" : ` → ${href}`}`;
    }
    case "submit": {
      const href = address(step.target.href);
      return `${at} submitted the ${what(step.target)}${href === undefined ? "" : ` to ${href}`}`;
    }
    case "key":
      return `${at} pressed ${KEY.test(step.key) ? step.key : quoted(step.key)} in ${what(step.target)}`;
    case "input":
      return step.value === undefined
        ? `${at} filled ${what(step.target)} (a secret: not recorded)`
        : `${at} set ${what(step.target)} to ${quoted(step.value)}`;
  }
}

/** The pictures the message carries: the first and the last, and others between, as many as a message takes. */
export function chosenFrames(frames: readonly DemonstrationFrame[]): DemonstrationFrame[] {
  const fitting = frames.filter((frame) => frame.jpeg.byteLength <= MAX_IMAGE_BYTES);
  const count = Math.min(MAX_IMAGES_PER_MESSAGE, fitting.length);
  if (count <= 1) return fitting.slice(fitting.length - count);
  const picked = Array.from({ length: count }, (_, at) =>
    Math.round((at * (fitting.length - 1)) / (count - 1)),
  ).map((index) => fitting[index]!);
  // The last picture, of the page the person ended on, is dropped last.
  while (picked.reduce((sum, frame) => sum + frame.jpeg.byteLength, 0) > MAX_MESSAGE_IMAGE_BYTES)
    picked.splice(picked.length > 1 ? picked.length - 2 : 0, 1);
  return picked;
}

const base64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

/** The person's message the demonstration becomes. */
export function demonstrationText(
  author: string,
  description: string,
  demonstration: Demonstration,
  kept: string,
  pictures: number,
): string {
  const { startedAt, endedAt, steps, frames } = demonstration;
  const listed = steps.map((step, at) => `${at + 1}. ${describeStep(step, startedAt)}`);
  return [
    `[${author}]`,
    `[I demonstrated a task in the workspace's browser for you to learn. The recording took ${clock(endedAt - startedAt)}, ` +
      `with ${steps.length} steps and ${frames.length} pictures, ${pictures} of them here; all of it is on your computer ` +
      `at ${kept}. What I said the task is for:]`,
    description.trim() === "" ? "(nothing)" : description.trim(),
    "[The steps, as the browser saw them:]",
    listed.length === 0 ? "(no steps were recorded)" : listed.join("\n"),
    "[Draft a skill from this demonstration: when to use it, the inputs and access it needs, the steps in order with " +
      "what to check after each, how to tell it worked, what to return, and what needs my approval. Fill in what one " +
      "example cannot show (choices I made, failures to expect) as questions. Show me the draft, and save it with " +
      "save_skill once I approve it.]",
  ].join("\n");
}

/**
 * Admits a stopped demonstration as the person's message in `conversation`: its files go to the computer, and the
 * message carries the steps and up to four pictures. Admitted once: the same recording sent again lands nowhere new.
 */
export async function admitDemonstration(
  deps: {
    readonly harness: Harness;
    readonly conversation: Conversation;
    readonly computer: SandboxPort | undefined;
  },
  input: DemonstrationInput,
  context: Context,
): Promise<DemonstrationResult> {
  const { harness, conversation, computer } = deps;
  const { demonstration } = input;
  const description = input.description.slice(0, MAX_DEMONSTRATION_DESCRIPTION);
  const requestId = `demonstration:${demonstration.startedAt}`;
  const steps = demonstration.steps.length;
  const known = await harness.commit(
    (tx) => tx.submissionByRequest(conversation.id, requestId),
    context,
  );
  if (known !== undefined) return { ok: true, conversationId: conversation.id, steps };
  const directory = `${DEMONSTRATIONS_DIRECTORY}/${new Date(demonstration.startedAt).toISOString().replace(/[:.]/gu, "-")}`;
  let kept = "nowhere: this workspace has no computer";
  if (computer !== undefined) {
    const base = `${computer.root}/${directory}`;
    await computer.write(
      `${base}/demonstration.json`,
      `${JSON.stringify(
        {
          description,
          startedAt: demonstration.startedAt,
          endedAt: demonstration.endedAt,
          steps: demonstration.steps,
          frames: demonstration.frames.map((frame, at) => ({
            at: frame.at,
            url: frame.url,
            file: `frame-${String(at + 1).padStart(2, "0")}.jpg`,
          })),
        },
        null,
        2,
      )}\n`,
    );
    for (const [at, frame] of demonstration.frames.entries())
      await computer.write(`${base}/frame-${String(at + 1).padStart(2, "0")}.jpg`, frame.jpeg);
    kept = directory;
  }
  const images: PromptImage[] = chosenFrames(demonstration.frames).map((frame) => ({
    type: "image/jpeg",
    data: base64(frame.jpeg),
  }));
  const text = demonstrationText(input.author, description, demonstration, kept, images.length);
  const said = `Demonstrated a task (${steps} steps): ${description.trim() || "no description"}`;
  await admitPrompt(
    harness,
    conversation,
    {
      content: promptContent(text, images),
      requestId,
      entry: {
        kind: PERSON_INPUT_KIND,
        data: {
          author: input.author,
          text: said,
          images,
          at: demonstration.endedAt,
        },
      },
    },
    input.identity,
    context,
  );
  return { ok: true, conversationId: conversation.id, steps, text: said };
}
