// The workspace's email: the address its bots give out, the sender they write with, and mail to the address reaching
// the bot it is for (src/email.ts, src/email-route.ts).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { computerId } from "../workspaces.ts";
import { deliverEmail, type EmailSender, type InboundEmail, WorkspaceEmail } from "../email.ts";
import { sessionIndex } from "../session-index.ts";
import type { SessionHost } from "./host.ts";

/** The readable part of a workspace's address: its repository's name, or `bots`. */
const readableLocal = (repo: string): string =>
  (repo.split("/").at(-1) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 24) || "bots";

/**
 * The workspace's address, kept in its own document where every bot's prompt reads it: given once by the directory,
 * and the same for good. Without `EMAIL_DOMAIN` the workspace has none, and its bots are told nothing of email.
 */
export async function claimEmailAddress(
  host: Pick<SessionHost, "objectName" | "repo">,
  harness: Harness,
  env: Pick<Env, "EMAIL_DOMAIN" | "SESSION_INDEX">,
): Promise<void> {
  const domain = (env.EMAIL_DOMAIN ?? "").toLowerCase();
  const name = host.objectName;
  const kept = (await harness.snapshot(WorkspaceEmail, BACKGROUND_CONTEXT))?.address;
  // Email turned off: the bots stop giving out an address that takes no mail. The directory keeps it, so turning email
  // on again gives the workspace the same one.
  if (domain === "" || name === undefined) {
    if (kept !== undefined)
      await harness.commit(async (tx) => {
        delete (await tx.doc(WorkspaceEmail)).address;
      }, BACKGROUND_CONTEXT);
    return;
  }
  // Given once: an open that finds it on this domain asks the directory nothing.
  if (kept?.endsWith(`@${domain}`) === true) return;
  const local = await sessionIndex(env).emailAddress(name, readableLocal(host.repo), Date.now());
  const address = `${local}@${domain}`;
  await harness.commit(async (tx) => {
    const stored = await tx.doc(WorkspaceEmail);
    if (stored.address !== address) stored.address = address;
  }, BACKGROUND_CONTEXT);
}

/** Cloudflare's `send_email` binding as the bots' sender, or `undefined` while the owner has not added it. */
export function emailSender(binding: SendEmail | undefined): EmailSender | undefined {
  if (binding === undefined) return undefined;
  return async (message) => {
    const sent = await binding.send({
      from:
        message.from.name === undefined
          ? message.from.address
          : { email: message.from.address, name: message.from.name },
      to: [...message.to],
      ...(message.cc.length === 0 ? {} : { cc: [...message.cc] }),
      subject: message.subject,
      text: message.text,
      ...(message.inReplyTo === undefined
        ? {}
        : { headers: { "In-Reply-To": message.inReplyTo, References: message.inReplyTo } }),
    });
    return { messageId: sent.messageId };
  };
}

/**
 * A message to the workspace's address, routed by the Worker's `email()` handler (src/email-route.ts): it reaches the
 * bot it is for, with its attachments on the workspace's computer.
 */
export async function email(
  host: SessionHost,
  inbound: InboundEmail,
): Promise<{ readonly result: string }> {
  host.refuseErased();
  await host.arm({ ...host.harness.wake(), active: true });
  const delivery = await deliverEmail(
    host.harness,
    host.sandboxes(computerId(host.objectId)),
    inbound,
    // The gate an event trigger reads: mail that arrives while the workspace may not spend is kept, not run.
    () => host.agent.spend.work(),
    BACKGROUND_CONTEXT,
  );
  return {
    result:
      delivery.kind === "ignored"
        ? `ignored: ${delivery.reason}`
        : `${delivery.duplicate ? "already delivered" : delivery.held ? "kept while the workspace may not spend" : "delivered"} to conversation ${delivery.conversationId}`,
  };
}
