import { textPrefix } from "../shared/client/display-text.ts";
// A reply's Markdown as the blocks the chat draws: its paragraphs, code, tables, media and links.
import { Lexer, type Token, type Tokens, walkTokens } from "marked";
import { readMarkdown } from "../shared/said.ts";
import type { Result } from "../app.contract.d.ts";
import { origin } from "./http.ts";

/** The browser can show these sources directly, with ordinary links as the fallback for other destinations. */
function mediaSource(href: string): { url: URL; relative: boolean; sameSite: boolean } | undefined {
  try {
    const relative = /^\/(?![\/\\])/u.test(href);
    if (!relative && !/^https?:\/\//iu.test(href)) return undefined;
    const url = new URL(href, "https://local.invalid");
    const fixture = url.origin === origin && url.hostname === "127.0.0.1";
    if ((!fixture && url.protocol !== "https:") || url.username || url.password) return undefined;
    if (relative && (url.origin !== "https://local.invalid" || url.pathname.startsWith("//")))
      return undefined;
    return { url, relative, sameSite: relative || fixture };
  } catch {
    return undefined;
  }
}

/** Find label boundaries in the original Markdown, including escapes and code spans. */
function rawLinkLabel(raw: string): { start: number; end: number } | undefined {
  const opening = raw.startsWith("![") ? 1 : raw.startsWith("[") ? 0 : -1;
  if (opening < 0) return undefined;
  let nesting = 1;
  const syntax = /\\.|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|[\[\]]/gu;
  for (const part of raw.slice(opening + 1).matchAll(syntax)) {
    if (part[0] === "[") nesting++;
    if (part[0] === "]" && --nesting === 0) {
      return { start: opening + 1, end: opening + part.index + 1 };
    }
  }
  return undefined;
}

/** Keep the label's escapes and code spans while passing the lexer’s destination to Exact. */
function linkMarkdown(
  { raw, href }: Tokens.Link | Tokens.Image,
  citation: (raw: string) => string | undefined,
): string {
  const marker = citation(raw);
  if (marker !== undefined) return marker;
  const label = rawLinkLabel(raw);
  if (!label) return raw;
  return `${raw.slice(0, label.end + 1)}(<${href.replace(/[<>\s\\]/gu, encodeURIComponent)}>)`;
}

/** Resolve links from parsed tokens and keep code, escaped text and raw HTML as source. */
function resolveReplyLinks(
  source: string,
  tokens: Token[],
  citation: (raw: string) => string | undefined,
): string {
  let cursor = 0;
  let result = "";
  const write = (parts: Token[]) => {
    for (const token of parts) {
      const guarded = ["link", "image", "code", "codespan", "escape", "html"].includes(token.type);
      if (!guarded) {
        if (token.type === "list") {
          for (const item of (token as Tokens.List).items) write(item.tokens);
        } else if ("tokens" in token && Array.isArray(token.tokens)) {
          write(token.tokens);
        }
        continue;
      }
      const start = source.indexOf(token.raw, cursor);
      if (start < 0) continue;
      result += source.slice(cursor, start);
      cursor = start + token.raw.length;
      result +=
        token.type === "link" || token.type === "image"
          ? linkMarkdown(token as Tokens.Link | Tokens.Image, citation)
          : token.raw;
    }
  };
  write(tokens);
  return result + source.slice(cursor);
}

/** Preserve a paragraph fragment through Exact’s block scanner without rewriting literal code. */
function paragraphFragment(text: string): string {
  const source = text.trimStart();
  type Span = { start: number; end: number };
  const codeSpans: Span[] = [];
  const links: Span[] = [];
  const locateInline = (tokens: Token[], input: string, offset: number) => {
    let cursor = 0;
    for (const token of tokens) {
      const start = input.indexOf(token.raw, cursor);
      if (start < 0) continue;
      cursor = start + token.raw.length;
      const span = { start: offset + start, end: offset + cursor };
      if (token.type === "codespan") codeSpans.push(span);
      if (token.type === "link" || token.type === "image") {
        if (token.type === "link") links.push(span);
        const label = rawLinkLabel(token.raw);
        if (label) {
          // Marked unescapes brackets before lexing link children, so their offsets
          // may not match the raw label. Lex the source label for literal code spans.
          const raw = token.raw.slice(label.start, label.end);
          const lexer = new Lexer();
          lexer.state.inLink = true;
          locateInline(lexer.inlineTokens(raw), raw, span.start + label.start);
        }
      } else if ("tokens" in token && Array.isArray(token.tokens)) {
        locateInline(token.tokens, token.raw, span.start);
      }
    }
  };
  locateInline(Lexer.lexInline(source), source, 0);
  const contains = (spans: Span[], position: number) =>
    spans.some(({ start, end }) => start <= position && position < end);

  return source.replace(
    /\n|^([ \t]{0,3})([>#]|[+*-](?=[ \t]|$)|(\d{1,9})([.)])(?=[ \t]|$))/gmu,
    (
      match,
      indent: string | undefined,
      marker: string | undefined,
      number: string | undefined,
      punctuation: string | undefined,
      start: number,
    ) => {
      const position = start + (indent?.length ?? 0);
      if (contains(codeSpans, position)) return match;
      if (contains(links, position)) return match === "\n" ? " " : match;
      if (indent === undefined) return match;
      return punctuation ? indent + number + "\\" + punctuation : indent + "\\" + marker;
    },
  );
}

export function replyBlocks(
  source: string,
  paragraphs: readonly string[],
): Result<"follow">["liveBlocks"] {
  const blocks: Result<"follow">["liveBlocks"] = [];
  const add = (kind: string, text: string, url = "", rows: string[][] = [], detail = "") => {
    blocks.push({
      idx: blocks.length,
      kind,
      text,
      url,
      detail,
      rows: rows.map((cells, idx) => ({
        idx,
        cells: cells.map((text, column) => ({ column, text })),
      })),
    });
  };
  // Read the full turn so a blank line inside a fenced block stays part of its code.
  const markdown = readMarkdown(source);
  const hasDefinitions = Object.keys(markdown.links).length > 0;
  const footnotes = new Map<string, string>();
  for (const { type, raw } of markdown) {
    const prefix = type === "def" ? /^ {0,3}(\[\^[^\]\s]+\]):[ \t]*/u.exec(raw) : null;
    const marker = prefix?.[1];
    if (prefix && marker !== undefined && !footnotes.has(marker)) {
      footnotes.set(marker, raw.slice(prefix[0].length).trim());
    }
  }
  const cited = new Map<string, number>();
  const citation = (raw: string): string | undefined => {
    if (!footnotes.has(raw)) return undefined;
    const number = cited.get(raw) ?? cited.size + 1;
    cited.set(raw, number);
    return `[${number}]`;
  };
  let rich = false;
  const prose = (raw: string, tokens: Token[]): string => {
    const source = raw.trimEnd();
    const text = hasDefinitions ? resolveReplyLinks(source, tokens, citation) : source;
    if (text !== source) rich = true;
    return text;
  };
  const addMedia = (media: Tokens.Image | Tokens.Link): boolean => {
    const src = footnotes.has(media.raw) ? undefined : mediaSource(media.href);
    if (!src) return false;
    const { url, relative, sameSite } = src;
    const path = url.pathname.toLowerCase();
    const extension = /\.([a-z0-9]+)$/u.exec(path)?.[1] ?? "";
    let kind = "link";
    if (
      media.type === "image" ||
      (sameSite && /^(avif|gif|jpe?g|png|webp|svg|bmp|ico)$/u.test(extension))
    ) {
      kind = sameSite ? "image" : "external-image";
    } else if (/^(mp4|webm|mov|m4v)$/u.test(extension)) {
      kind = "video";
    } else if (/^(mp3|m4a|aac|wav|ogg|opus|flac)$/u.test(extension)) {
      kind = "audio";
    } else if (/^(pdf|csv|tsv|docx?|xlsx?|pptx?|zip|json|txt|md)$/u.test(extension)) {
      kind = "file";
    }
    const href = relative ? `${url.pathname}${url.search}${url.hash}` : url.href;
    const title =
      media.text !== "" && media.text !== media.href
        ? media.text
        : kind === "link"
          ? sameSite
            ? url.pathname
            : url.hostname
          : (url.pathname.split("/").at(-1) ?? "");
    const detail =
      kind === "file"
        ? [extension.toUpperCase(), sameSite ? "" : url.hostname].filter(Boolean).join(" · ")
        : sameSite
          ? ""
          : url.hostname;
    add(kind, title, href, [], detail);
    rich = true;
    return true;
  };
  for (const token of markdown) {
    if (token.type === "space" || token.type === "def") continue;
    if (token.type === "table") {
      const { header, rows } = token as Tokens.Table;
      const cells = (row: Tokens.TableCell[]) => row.map((cell) => prose(cell.text, cell.tokens));
      add("table", "", "", [cells(header), ...rows.map(cells)]);
      rich = true;
    } else if (token.type === "code") {
      const code = token as Tokens.Code;
      add("code", code.text, "", [], textPrefix(code.lang?.trim().split(/\s+/u, 1)[0] ?? "", 32));
      rich = true;
    } else {
      const part =
        token.type === "paragraph" && token.tokens?.length === 1 ? token.tokens[0] : undefined;
      const media =
        part?.type === "image" || part?.type === "link"
          ? (part as Tokens.Image | Tokens.Link)
          : undefined;
      if (media && addMedia(media)) continue;
      if (token.type === "paragraph" && token.tokens?.some((part) => part.type === "image")) {
        let pending: Token[] = [];
        let split = false;
        const flush = () => {
          const raw = pending
            .map((part) => part.raw)
            .join("")
            .trimEnd();
          if (raw.trim()) add("prose", paragraphFragment(prose(raw, pending)));
          pending = [];
        };
        for (const part of token.tokens) {
          if (part.type === "image" && mediaSource((part as Tokens.Image).href)) {
            flush();
            addMedia(part as Tokens.Image);
            split = true;
          } else {
            pending.push(part);
          }
        }
        if (split) {
          flush();
          continue;
        }
      }
      add("prose", prose(token.raw, [token]));
      if (token.type === "list") {
        // Preserve list numbering and indentation, with the images just beneath the list.
        walkTokens([token], (part) => {
          if (part.type === "image") addMedia(part as Tokens.Image);
        });
      }
    }
  }
  if (rich) {
    if (cited.size > 0) {
      add(
        "prose",
        [...cited].map(([marker, number]) => `${number}. ${footnotes.get(marker)}`).join("\n"),
      );
    }
    return blocks;
  }
  // Ordinary replies keep their paragraph boundaries, selection indices and normal Markdown formatting.
  blocks.length = 0;
  for (const paragraph of paragraphs) add("prose", paragraph);
  return blocks;
}
