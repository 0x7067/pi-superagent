import PostalMime from "postal-mime";
import { type InboundEmail, MAX_EMAIL_BYTES, splitAddress } from "./email.ts";
import { sessionIndex } from "./session-index.ts";

/**
 * What a message's `Authentication-Results` says of DMARC: Cloudflare adds the header to every message it routes
 * (https://developers.cloudflare.com/email-service/api/route-emails/email-handler/), and a sender whose domain passes
 * DMARC is who the From line says.
 */
export const dmarcPassed = (results: string | null): boolean =>
  results !== null && /\bdmarc=pass\b/iu.test(results);

/** The words of an HTML-only message: tags dropped, the common entities read, blank runs folded. */
export function htmlText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/giu, "")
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
    .trim();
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
    authenticated: dmarcPassed(message.headers.get("Authentication-Results")),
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
  console.log(JSON.stringify({ message: "Email routed", workspace, ...result }));
}
