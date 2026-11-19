import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { checkPromptImage, imageDroppedNote, IMAGE_PROBLEMS } from "./image.ts";

/** One message's content with every image checked, or `undefined` when each image already checks. */
function checkedContent(
  content: readonly (TextContent | ImageContent)[],
): (TextContent | ImageContent)[] | undefined {
  let changed = false;
  const parts = content.map((part): TextContent | ImageContent => {
    if (part.type !== "image") return part;
    const checked = checkPromptImage({ type: part.mimeType, data: part.data });
    if (!checked.ok) {
      changed = true;
      return { type: "text", text: imageDroppedNote(IMAGE_PROBLEMS[checked.problem].note) };
    }
    if (!checked.converted) return part;
    changed = true;
    return { ...part, mimeType: checked.type };
  });
  return changed ? parts : undefined;
}

/**
 * `messages` with every image part checked, or `undefined` when none of them needed a change: a type the bytes are
 * is corrected in this request, and an image the model cannot read is replaced by a note saying so and why.
 */
export function checkedMessages(messages: readonly Message[]): Message[] | undefined {
  let changed = false;
  const checked = messages.map((message): Message => {
    // Only these two carry images: a person's message and the result of a tool that read one.
    if (message.role !== "user" && message.role !== "toolResult") return message;
    if (!Array.isArray(message.content)) return message;
    const content = checkedContent(message.content);
    if (content === undefined) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? checked : undefined;
}

/**
 * The hook a generation task runs before a request leaves, whenever pi-ai rebuilds it: the images it carries are
 * checked once more. It is what keeps a conversation working when an image stored before these checks cannot be read:
 * the image is not sent, and its place in that request says it was not.
 */
export const imageGuardHooks = [
  hook(GenerationTask, {
    beforeRequest: ({ messages }) => {
      const checked = checkedMessages(messages);
      return checked === undefined ? undefined : { messages: checked };
    },
  }),
];

/**
 * The image guard as an extension of its own, for an agent that selects nothing else this module is part of. The
 * conversations that receive images already select the `chat` and `coding` extensions, which carry the same hooks.
 */
export const imageGuardExtension = defineExtension({
  name: "image-guard",
  hooks: imageGuardHooks,
});
