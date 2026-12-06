// What Stop hands back: the person's waiting messages, as one unsent draft. One quote fits the composer; several
// messages keep their words, quote marks included, so nothing is dropped to make them one quote.
import type { ImagePart } from "../protocol.ts";
import { parseQuotedReply } from "./quote.ts";

export type RestoredDraft = {
  readonly text: string;
  readonly quoteAuthor: string;
  readonly quoteText: string;
  readonly images: readonly ImagePart[];
};

/** The waiting messages as the composer holds one draft: words, at most one quote, and every picture. */
export function restoredDraft(
  messages: readonly { readonly text: string; readonly images: readonly ImagePart[] }[],
): RestoredDraft {
  const images = messages.flatMap((message) => message.images);
  if (messages.length === 1) {
    const text = messages[0]?.text ?? "";
    const parts = text.split(/\n{2,}/);
    const quote = parseQuotedReply(parts[0] ?? "");
    if (quote !== undefined) {
      return {
        text: parts.slice(1).join("\n\n"),
        quoteAuthor: quote.author,
        quoteText: quote.text,
        images,
      };
    }
  }
  return {
    text: messages
      .map((message) => message.text)
      .filter((text) => text !== "")
      .join("\n\n"),
    quoteAuthor: "",
    quoteText: "",
    images,
  };
}
