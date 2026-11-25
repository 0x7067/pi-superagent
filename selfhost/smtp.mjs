// Mail to the workspaces' addresses on a machine of your own (docs/operations.md, "Self-host"): where Cloudflare Email
// Routing hands production's Worker each message, this SMTP server hands it to the agent's `email()` handler
// (src/email-route.ts) through wrangler's local email trigger, and answers the sender with the handler's verdict.
//
//   node selfhost/smtp.mjs   with EMAIL_DOMAIN, AGENT_PORT (the agent's loopback port) and SMTP_PORT (default 25)
import { authenticate } from "mailauth";
import { SMTPServer } from "smtp-server";

const domain = (process.env.EMAIL_DOMAIN ?? "").toLowerCase();
const agent = `http://127.0.0.1:${process.env.AGENT_PORT ?? "8787"}`;
const port = Number(process.env.SMTP_PORT ?? "25");
// Production's bound (src/email-route.ts): Cloudflare takes no larger message.
const MAX_BYTES = 25 * 1024 * 1024;
// The handler reads a sender's DMARC verdict from the first Authentication-Results, under the name of the MX it trusts
// (src/email-route.ts, dmarcPassed): this server is that MX here, so it writes its verdict under that name, on top.
const VERDICT_FROM = "mx.cloudflare.net";

if (domain === "") {
  console.error("smtp: EMAIL_DOMAIN is not set");
  process.exit(1);
}

const smtpError = (message, responseCode) => Object.assign(new Error(message), { responseCode });
const ownDomain = (address) => address.toLowerCase().split("@").at(-1) === domain;

/** A message the handler reads needs a Message-ID, as one Cloudflare accepts has; a sender that left it out gets one. */
function withMessageId(raw) {
  const headerEnd = raw.indexOf("\r\n\r\n");
  const head = raw.subarray(0, headerEnd === -1 ? raw.length : headerEnd).toString("latin1");
  if (/^message-id:/imu.test(head)) return raw;
  const id = `<${crypto.randomUUID()}@${domain}>`;
  return Buffer.concat([Buffer.from(`Message-ID: ${id}\r\n`), raw]);
}

/** Hands one message for one recipient to the handler: 200 delivered, 400 refused with its reason, else try later. */
async function deliver(from, to, raw) {
  const url = `${agent}/cdn-cgi/local/email?${new URLSearchParams({ from, to })}`;
  const response = await fetch(url, { method: "POST", body: raw }).catch(() => undefined);
  if (response === undefined) throw smtpError("The agent is not answering; try again later", 451);
  const body = await response.text();
  if (response.ok) return;
  const refused = /^Worker rejected email with the following reason: (.*)$/su.exec(body)?.[1];
  if (response.status === 400 && refused !== undefined) throw smtpError(refused, 550);
  if (response.status === 400) throw smtpError(body.slice(0, 200), 554);
  console.error(`smtp: the agent answered ${response.status} for ${to}: ${body.slice(0, 300)}`);
  throw smtpError("The message could not be delivered now; try again later", 451);
}

const server = new SMTPServer({
  name: domain,
  banner: "pi-superagent",
  authOptional: true,
  disabledCommands: ["AUTH"],
  size: MAX_BYTES,
  logger: false,
  onRcptTo(address, _session, done) {
    // Mail for any other domain is refused at once: this server relays nothing.
    if (!ownDomain(address.address)) return done(smtpError("Relay access denied", 550));
    done();
  },
  onData(stream, session, done) {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", async () => {
      if (stream.sizeExceeded) return done(smtpError("Message is larger than 25 MB", 552));
      const received = withMessageId(Buffer.concat(chunks));
      const from = session.envelope.mailFrom?.address ?? "";
      // SPF, DKIM and DMARC, as Cloudflare checks them; a check that cannot finish leaves the sender unverified.
      const verdict = await authenticate(received, {
        ip: session.remoteAddress,
        helo: session.hostNameAppearsAs,
        sender: from,
        mta: VERDICT_FROM,
        disableArc: true,
        disableBimi: true,
      }).catch((error) => {
        console.error(`smtp: could not check mail from ${from || "<>"}: ${error.message}`);
        // Still on top, so an Authentication-Results the sender wrote is never read as this server's.
        return { headers: `Authentication-Results: ${VERDICT_FROM}; dmarc=temperror\r\n` };
      });
      const raw = Buffer.concat([Buffer.from(verdict.headers), received]);
      try {
        for (const { address } of session.envelope.rcptTo) await deliver(from, address, raw);
        console.error(
          `smtp: delivered ${raw.length} bytes from ${from || "<>"} to ${session.envelope.rcptTo.length}`,
        );
        done();
      } catch (error) {
        console.error(`smtp: refused mail from ${from || "<>"}: ${error.message}`);
        done(error);
      }
    });
  },
});
server.on("error", (error) => console.error(`smtp: ${error.message}`));
server.listen(port, () => console.error(`smtp: receiving mail for @${domain} on port ${port}`));
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => server.close(() => process.exit(0)));
