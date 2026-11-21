import { connect } from "cloudflare:sockets";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { EgressAnswer } from "../connectors.ts";

/**
 * The way out of a workspace's sandboxes (ADR 0001, "Secrets never live on the computer"): every request a Nimbus
 * sandbox makes, git's included, leaves through this entrypoint, which asks the workspace's Session to sign it. A
 * connector's credential is added here, in the sandbox Worker, as the request leaves; nothing on the computer, its
 * environment or its files, holds one. GitHub's token reaches git as git's transport on github.com
 * (`signatureFor` in src/connectors.ts), so the computer clones and pushes a private repository with no token of its
 * own.
 *
 * Nimbus sends a sandbox's whole network here once a session has an egress (`NimbusSession.workspaceEgress()`,
 * `@nimbus-sh/core` `_shared/workspace-network.ts`): HTTP through `fetch`, plain TCP sockets through `connect`, and TLS
 * sockets through `connectTls`, which this entrypoint opens itself. A program's STARTTLS upgrade is refused under an
 * egress (Nimbus's `EGRESS_STARTTLS_REFUSAL`).
 */

/** How long the hosts a workspace signs are kept, so requests to other hosts do not wake its Session. */
export const SIGNED_HOSTS_TTL_MS = 10_000;

/** The sandboxes of a workspace are named after its Session (`computerId`, a subagent's `<session>-<child>`). */
const SANDBOX_NAME = /^superagent:agent:([0-9a-f]{64})-/u;

/** The Session a Nimbus sandbox belongs to, from its Durable Object's name; `undefined` for one of no workspace. */
export function sandboxSession(name: string | undefined): string | undefined {
  return name === undefined ? undefined : SANDBOX_NAME.exec(name)?.[1];
}

/** What the egress asks of the workspace's Session (`Session.signEgress`). */
export type EgressSigner = { signEgress(url: string, method: string): Promise<EgressAnswer> };

/** The hosts each Session signed when it was last asked, until when. One isolate's memory, not a record. */
export type SignedHosts = Map<
  string,
  { readonly hosts: ReadonlySet<string>; readonly until: number }
>;

/**
 * A request of a sandbox on its way out: signed when its host is one the workspace signs and it only reads or is git's
 * transport (`egressSigns` in src/connectors.ts), as it is otherwise. A write to a connected app leaves unsigned, so the
 * service refuses it: the computer runs without approval, and a bot writes to an app with `http_request`, which asks a
 * person first. A signed request follows no redirect, so its credential goes nowhere but the host it is for.
 */
export async function egressFetch(
  request: Request,
  session: { readonly id: string; readonly signer: EgressSigner },
  known: SignedHosts,
  now: number,
  fetcher: (request: Request) => Promise<Response> = (each) => fetch(each),
): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:") return fetcher(request);
  const kept = known.get(session.id);
  if (kept !== undefined && kept.until > now && !kept.hosts.has(url.hostname.toLowerCase()))
    return fetcher(request);
  const answer = await session.signer.signEgress(url.href, request.method);
  known.set(session.id, { hosts: new Set(answer.hosts), until: now + SIGNED_HOSTS_TTL_MS });
  if (answer.signature === undefined) return fetcher(request);
  const signed = new Request(request, { redirect: "manual" });
  signed.headers.set(answer.signature.name, answer.signature.value);
  return fetcher(signed);
}

const signedHosts: SignedHosts = new Map();

/** Which Session's sandbox the egress serves: minted by `NimbusSession.workspaceEgress()`. */
export type EgressProps = { readonly session: string };

export class ComputerEgress extends WorkerEntrypoint<Env, EgressProps> {
  override fetch(request: Request): Promise<Response> {
    const id = this.ctx.props.session;
    const namespace = this.env.SESSIONS;
    return egressFetch(
      request,
      { id, signer: namespace.get(namespace.idFromString(id)) },
      signedHosts,
      Date.now(),
    );
  }

  /** A program's plain TCP socket: to the address it asked for, as it would go without an egress. */
  override async connect(socket: Socket): Promise<void> {
    const { localAddress } = await socket.opened;
    if (localAddress === undefined) {
      await socket.close();
      return;
    }
    const upstream = connect(localAddress, { allowHalfOpen: true });
    try {
      await upstream.opened;
      await Promise.all([
        socket.readable.pipeTo(upstream.writable),
        upstream.readable.pipeTo(socket.writable),
      ]);
    } finally {
      await Promise.allSettled([socket.close(), upstream.close()]);
    }
  }

  /** A program's TLS socket, made here: its plaintext streams. A name other than the host's cannot be presented. */
  async connectTls(target: {
    readonly hostname: string;
    readonly port: number;
    readonly servername?: string;
  }): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }> {
    if (target.servername !== undefined && target.servername !== target.hostname)
      throw new Error(
        `TLS to ${target.hostname} as ${target.servername} is not supported: the egress presents the host's own name`,
      );
    const socket = connect(
      { hostname: target.hostname, port: target.port },
      { secureTransport: "on", allowHalfOpen: true },
    );
    await socket.opened;
    return { readable: socket.readable, writable: socket.writable };
  }
}
