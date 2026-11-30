/** A prefix within the UTF-16 limit that keeps surrogate pairs together. */
export function textPrefix(text: string, limit: number): string {
  const prefix = text.slice(0, limit);
  const last = prefix.charCodeAt(prefix.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}
