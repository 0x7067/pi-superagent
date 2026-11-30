/** A prefix within the UTF-16 limit that keeps surrogate pairs together. */
export function textPrefix(text: string, limit: number): string {
  const prefix = text.slice(0, limit);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

/** Clip text within its UTF-16 limit, reserving room for an ellipsis and keeping surrogate pairs together. */
export function ellipsize(
  text: string,
  limit: number,
  whitespace: "preserve" | "trim" = "preserve",
): string {
  if (text.length <= limit) return text;
  if (limit < 1) return "";
  const prefix = textPrefix(text, limit - 1);
  return `${whitespace === "trim" ? prefix.trimEnd() : prefix}…`;
}

/** Trim the first line and reserve space for an ellipsis if the preview needs clipping. */
export function firstLinePreview(text: string, limit: number): string {
  const line = (text.split("\n", 1)[0] ?? "").trim();
  return ellipsize(line, limit, "trim");
}
