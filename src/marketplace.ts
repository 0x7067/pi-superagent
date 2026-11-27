import { boundedText } from "./bounded-body.ts";
import { MAIN_BOT_PICTURE } from "./protocol.ts";
import type { BotTemplate } from "./templates.ts";

/** Rebuild the URL from its public listing slug. Queries, fragments and tracking never reach xAI. */
export function marketplaceListing(input: string): URL | undefined {
  const url = URL.parse(input.trim());
  if (url?.origin !== "https://x.ai" || url.username || url.password) return undefined;
  const add = /^\/bot\/[A-Za-z0-9_-]{21}\/?$/u.exec(url.pathname);
  if (add) return new URL(url.pathname.replace(/\/$/u, ""), url.origin);
  const slug = /^\/bot\/marketplace\/bots\/([a-z0-9][a-z0-9-]{0,150})\/?$/u.exec(url.pathname)?.[1];
  return slug ? new URL(`/bot/marketplace/bots/${slug}`, url.origin) : undefined;
}

const invalid = () => new Error("This listing has a template format this workspace cannot import.");
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
const list = (value: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw invalid();
  return value.map(record);
};

/** React Flight terminates JSON rows with a newline, and text rows with a UTF-8 byte count. */
function marketplaceData(html: string) {
  const chunks = [
    ...html.matchAll(/<script[^>]*>self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)<\/script>/gu),
  ];
  const bytes = new TextEncoder().encode(chunks.map((m) => JSON.parse(m[1]!)).join(""));
  const decode = new TextDecoder();
  const strings = new Map<string, string>();
  const rows: unknown[] = [];
  let i = 0;
  while (i < bytes.length) {
    const colon = bytes.indexOf(58, i);
    if (colon < 0) throw invalid();
    const id = decode.decode(bytes.subarray(i, colon));
    i = colon + 1;
    if (bytes[i] === 84) {
      const comma = bytes.indexOf(44, i);
      if (comma < 0) throw invalid();
      const size = decode.decode(bytes.subarray(i + 1, comma));
      if (!/^[0-9a-f]+$/u.test(size)) throw invalid();
      i = comma + 1 + Number.parseInt(size, 16);
      if (i > bytes.length) throw invalid();
      strings.set("$" + id, decode.decode(bytes.subarray(comma + 1, i)));
    } else {
      const newline = bytes.indexOf(10, i);
      const end = newline < 0 ? bytes.length : newline;
      const line = decode.decode(bytes.subarray(i, end));
      if (line.includes('"addHref"') && (line.startsWith("[") || line.startsWith("{")))
        rows.push(JSON.parse(line));
      i = end + 1;
    }
  }
  const words = (value: unknown): string => {
    if (typeof value !== "string") throw invalid();
    if (value.startsWith("$$")) return value.slice(1);
    if (!/^\$[0-9a-f]+$/u.test(value)) return value;
    const text = strings.get(value);
    if (text === undefined) throw invalid();
    return text;
  };
  return { rows, words };
}

function findListing(rows: unknown[], matches: (t: Record<string, unknown>) => boolean) {
  while (rows.length) {
    const item = rows.pop();
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    if (typeof t.addHref === "string" && matches(t)) return t;
    for (const child of Object.values(t)) if (child && typeof child === "object") rows.push(child);
  }
  throw invalid();
}

export function readMarketplaceListing(html: string, slug: string): BotTemplate {
  const { rows, words } = marketplaceData(html);
  const t = findListing(rows, (item) => item.id === slug);
  const instructions = [
    words(t.description),
    words(t.instructions),
    ...list(t.memories).map((m) => words(m.description)),
    ...list(t.routines).map(
      (r) => `Suggested routine (requires setup): ${words(r.name)}. ${words(r.summary)}`,
    ),
    ...list(t.integrations).map(
      (i) => `Suggested integration: ${words(i.name)}. ${words(i.description)}`,
    ),
  ].filter(Boolean);
  const skills = list(t.skills).map((skill) => ({
    name: words(skill.name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, ""),
    description: words(skill.description),
    instructions: words(skill.content),
  }));
  if (new Set(skills.map((s) => s.name)).size !== skills.length) throw invalid();
  return {
    version: 1,
    name: words(t.name),
    picture: MAIN_BOT_PICTURE,
    instructions,
    skills,
    routines: [],
  };
}

async function marketplacePage(url: URL): Promise<string> {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`xAI returned HTTP ${response.status} for this listing.`);
  const html = await boundedText(response, 2_000_000);
  if (!html) throw invalid();
  return html;
}

export async function fetchMarketplaceListing(url: URL): Promise<BotTemplate> {
  if (url.pathname.startsWith("/bot/marketplace/bots/"))
    return readMarketplaceListing(await marketplacePage(url), url.pathname.split("/").at(-1)!);
  const index = await marketplacePage(new URL("https://x.ai/bot/marketplace"));
  const entry = findListing(marketplaceData(index).rows, (item) => item.addHref === url.pathname);
  const listing = marketplaceListing("https://x.ai/bot/marketplace/bots/" + entry.id);
  if (!listing) throw invalid();
  return readMarketplaceListing(await marketplacePage(listing), String(entry.id));
}
