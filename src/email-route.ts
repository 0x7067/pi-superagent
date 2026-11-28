import PostalMime from "postal-mime";
import { type InboundEmail, MAX_EMAIL_BYTES, splitAddress } from "./email.ts";
import { sessionIndex } from "./session-index.ts";
import { logEvent } from "./worker-log.ts";

/**
 * Whether the sender's domain passed DMARC, by Cloudflare's own verdict: Cloudflare prepends an
 * `Authentication-Results: mx.cloudflare.net; spf=…; dkim=…; dmarc=…` header to every message it routes
 * (https://developers.cloudflare.com/email-service/api/route-emails/email-handler/). Only the first such header in the
 * message is Cloudflare's; one further down, or one another server wrote, is the sender's to forge.
 */
export function dmarcPassed(first: string | undefined): boolean {
  return /^\s*mx\.cloudflare\.net\s*;/iu.test(first ?? "") && /\bdmarc=pass\b/iu.test(first ?? "");
}

/**
 * The first `Authentication-Results` of a message: from its raw headers in their order, or, when the raw message has
 * none, the first value of the routed message's own (a `Headers` joins repeats with ", " in their order).
 */
const firstResults = (
  raw: readonly { readonly key: string; readonly value: string }[],
  routed: Headers,
): string | undefined =>
  raw.find(({ key }) => key === "authentication-results")?.value ??
  routed.get("Authentication-Results")?.split(", ")[0];

/** The words of an HTML-only message: tags dropped, the common entities read, blank runs folded. */
export function htmlText(html: string): string {
  return (
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/giu, "")
      // A link keeps where it goes, as inert text after its words: a verification button is its URL.
      .replace(
        /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/giu,
        (_match, double: string | undefined, single: string | undefined, label: string) =>
          `${label} (${double ?? single ?? ""})`,
      )
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/giu, "\n")
      .replace(/<[^>]+>/gu, "")
      .replace(/&nbsp;/gu, " ")
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&quot;/gu, '"')
      .replace(/&#39;/gu, "'")
      .replace(/&amp;/gu, "&")
      .replace(/[ \t]+\n/gu, "\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim()
  );
}

/** A message as the route reads it: the envelope Cloudflare gives, and the raw bytes it parses. */
export type RoutedMessage = {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ArrayBuffer;
};

/** Parses a message to the workspace's address into what a bot reads. */
export async function parseEmail(message: RoutedMessage): Promise<InboundEmail> {
  const parsed = await PostalMime.parse(message.raw, { attachmentEncoding: "arraybuffer" });
  const sender = parsed.from?.address === undefined ? undefined : parsed.from;
  // A message without a Message-ID still lands once: its bytes stand in for one.
  const messageId =
    parsed.messageId ??
    `<${[...new Uint8Array(await crypto.subtle.digest("SHA-256", message.raw))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")}@no-message-id>`;
  return {
    messageId,
    from: {
      address: sender?.address ?? message.from,
      ...(sender?.name === undefined || sender.name === "" ? {} : { name: sender.name }),
    },
    to: message.to,
    subject: parsed.subject ?? "",
    ...(parsed.date === undefined ? {} : { date: parsed.date }),
    ...(parsed.inReplyTo === undefined ? {} : { inReplyTo: parsed.inReplyTo }),
    text: parsed.text?.trim() || htmlText(parsed.html ?? ""),
    authenticated: dmarcPassed(firstResults(parsed.headers, message.headers)),
    attachments: parsed.attachments.map((attachment) => ({
      filename: attachment.filename ?? "",
      mimeType: attachment.mimeType,
      content:
        typeof attachment.content === "string"
          ? new TextEncoder().encode(attachment.content)
          : new Uint8Array(attachment.content),
    })),
  };
}

/**
 * The Worker's `email()` handler: Cloudflare Email Routing hands it each message to the deployment's domain
 * (`EMAIL_DOMAIN`), and it finds the workspace whose address the message is for. A message for no workspace, for another
 * domain, or over the size bound is refused with a reason the sender's server reports back.
 */
export async function routeEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const domain = (env.EMAIL_DOMAIN ?? "").toLowerCase();
  const to = splitAddress(message.to);
  if (domain === "" || to.domain !== domain) {
    message.setReject("Address does not exist");
    return;
  }
  if (message.rawSize > MAX_EMAIL_BYTES) {
    message.setReject(`Message is larger than ${MAX_EMAIL_BYTES / (1024 * 1024)} MB`);
    return;
  }
  const workspace = await sessionIndex(env).emailWorkspace(to.local);
  if (workspace === undefined) {
    message.setReject("Address does not exist");
    return;
  }
  const email = await parseEmail({
    from: message.from,
    to: message.to,
    headers: message.headers,
    raw: await new Response(message.raw).arrayBuffer(),
  });
  const result = await env.SESSIONS.getByName(workspace).email(email);
  logEvent("Email routed", { workspace, ...result });
}
