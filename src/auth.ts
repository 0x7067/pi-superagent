import { sameSecret } from "./signatures.ts";
import {
  DEVICE_SIGNED_OUT,
  deviceDirectory,
  deviceLabel,
  devicePerson,
  olderDevicesOf,
} from "./devices.ts";
import type { SessionIndex } from "./session-index.ts";

/** What the Worker needs to decide who may use the chat API. */
export type AuthEnv = {
  /** `"off"` disables the check; for tests and local development only. */
  readonly AUTH?: string;
  /** Bearer token for scripts and service calls. */
  readonly ADMIN_TOKEN?: string;
  /** Signs device tokens that let a non-browser client act as a named person; empty disables them. */
  readonly PERSON_TOKEN_SECRET?: string;
  /** Holds the device directory (src/devices.ts), without which no device token signs in. */
  readonly SESSION_INDEX?: DurableObjectNamespace<SessionIndex>;
  /** Cloudflare Access team domain, such as `example.cloudflareaccess.com`. */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Audience tag of the Access application in front of this Worker. */
  readonly ACCESS_AUD?: string;
};

/** A `fetch`-compatible function, so a caller can route or fake the request. */
export type Fetch = typeof fetch;

export type Authorization =
  | {
      readonly ok: true;
      readonly via: "off" | "token" | "access" | "person";
      /** Who Cloudflare Access signed in; a service token has none. */
      readonly email?: string;
      /** The stable Cloudflare Access identity, when the assertion represents a person. */
      readonly subject?: string;
      /** The id of the device token that signed in, when one with an id did (src/devices.ts). */
      readonly device?: string;
      /**
       * When the device token that signed in without an id was issued, in milliseconds: the person's cutoff for such
       * tokens is held against it (src/devices.ts), at sign-in and again by the session that takes its socket.
       */
      readonly deviceIssuedAt?: number;
    }
  | { readonly ok: false; readonly reason: string };

type Jwk = JsonWebKey & { readonly kid?: string };

const encoder = new TextEncoder();

const base64Url = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const parseJson = (bytes: Uint8Array): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/** Marks a device token; a presented value is tried as one only when it carries this prefix. */
const PERSON_TOKEN_PREFIX = "pst_";

/** How long a device token stays valid after it is issued: 90 days. */
export const PERSON_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

const base64UrlEncode = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const personKey = (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    usage,
  ]);

/** The fingerprints of the secrets this isolate has seen, by secret. */
const keyIds = new Map<string, Promise<string>>();

/**
 * A fingerprint of the secret device tokens are signed with, which says nothing of the secret: the HMAC of a fixed
 * label under it. The device directory keeps it beside each token, so after `PERSON_TOKEN_SECRET` is rotated the tokens
 * the old secret signed, which no longer sign in, are listed no more.
 */
export function personKeyId(secret: string): Promise<string> {
  let id = keyIds.get(secret);
  if (id === undefined) {
    id = (async () => {
      const mac = await crypto.subtle.sign(
        "HMAC",
        await personKey(secret, "sign"),
        encoder.encode("pi-superagent device key id"),
      );
      return [...new Uint8Array(mac).slice(0, 8)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    })();
    keyIds.set(secret, id);
  }
  return id;
}

const signPersonToken = async (secret: string, claims: object): Promise<string> => {
  const payload = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
  const mac = await crypto.subtle.sign(
    "HMAC",
    await personKey(secret, "sign"),
    encoder.encode(payload),
  );
  return `${PERSON_TOKEN_PREFIX}${payload}.${base64UrlEncode(new Uint8Array(mac))}`;
};

/** What issuing a device token needs: the secret that signs it and the directory that records it. */
export type DeviceTokenEnv = {
  readonly PERSON_TOKEN_SECRET: string;
  readonly SESSION_INDEX: DurableObjectNamespace<SessionIndex>;
};

/**
 * Issues a device token naming `email`, valid until `PERSON_TOKEN_TTL_SECONDS` after `nowSeconds`. Its id is recorded
 * in the device directory first, so no token is handed out that the directory cannot list and revoke. The secret must
 * not be empty: WebCrypto refuses an empty HMAC key.
 */
export async function issuePersonToken(
  env: DeviceTokenEnv,
  email: string,
  nowSeconds: number,
  label?: unknown,
): Promise<{ token: string; id: string; expiresAt: number }> {
  const id = crypto.randomUUID();
  const expiresAt = nowSeconds + PERSON_TOKEN_TTL_SECONDS;
  await deviceDirectory(env).recordDevice(
    devicePerson(email),
    id,
    deviceLabel(label),
    nowSeconds * 1000,
    expiresAt * 1000,
    await personKeyId(env.PERSON_TOKEN_SECRET),
  );
  const token = await signPersonToken(env.PERSON_TOKEN_SECRET, { email, exp: expiresAt, jti: id });
  return { token, id, expiresAt };
}

/** What a device token claims, once its signature and expiry check out. */
export type PersonClaims = {
  readonly email: string;
  /** Its expiry, in seconds since the epoch. */
  readonly expiresAt: number;
  /** Its id; absent on a token issued before tokens carried one. */
  readonly id?: string;
};

/**
 * What a device token claims, or `null` when it is not a valid, unexpired token signed with `secret`. An empty
 * secret admits nothing. Whether the token is still in force is the device directory's to say (`authorize`).
 */
export async function verifyPersonToken(
  secret: string,
  token: string,
  nowSeconds: number,
): Promise<PersonClaims | null> {
  if (secret === "" || !token.startsWith(PERSON_TOKEN_PREFIX)) return null;
  const parts = token.slice(PERSON_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  const payload = parts[0]!;
  let mac: Uint8Array<ArrayBuffer>;
  try {
    mac = base64Url(parts[1]!);
  } catch {
    return null;
  }
  // The signature covers the encoded payload, so nothing in the payload is trusted before it verifies.
  const signed = await crypto.subtle.verify(
    "HMAC",
    await personKey(secret, "verify"),
    mac,
    encoder.encode(payload),
  );
  if (!signed) return null;

  let claims: Record<string, unknown> | undefined;
  try {
    claims = parseJson(base64Url(payload));
  } catch {
    return null;
  }
  if (claims === undefined) return null;
  // A token issued before ids carries its email and expiry alone; every token since carries its id too. A claim this
  // version does not know is ignored, as it is signed like the rest: a later version may add one, and a rollback to
  // this one must still admit its tokens.
  const { email, exp, jti } = claims;
  if (typeof email !== "string" || email === "") return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
  if (jti !== undefined && (typeof jti !== "string" || jti === "")) return null;
  if (exp <= nowSeconds) return null;
  return { email, expiresAt: exp, ...(jti === undefined ? {} : { id: jti }) };
}

/**
 * The device tokens this isolate saw refused, by person and id. A refusal never turns into an admission (a revoked id
 * stays revoked, an id the directory does not know was never issued, and an id issued to another person stays theirs),
 * so a refused device that keeps calling, as an app reconnecting every second does, is answered here without asking
 * the directory. Admissions are never remembered: each one asks the directory, so a revocation holds on the next
 * request in every isolate.
 */
const refusedDevices = new Set<string>();
const REFUSALS_KEPT = 4096;

const rememberRefusal = (key: string): void => {
  if (refusedDevices.size >= REFUSALS_KEPT) {
    const oldest = refusedDevices.values().next();
    if (oldest.done !== true) refusedDevices.delete(oldest.value);
  }
  refusedDevices.add(key);
};

/** When a device token was issued, in milliseconds: its expiry less the lifetime every device token has had. */
const issuedAtOf = (claims: PersonClaims): number =>
  (claims.expiresAt - PERSON_TOKEN_TTL_SECONDS) * 1000;

/** Whether the device directory still admits a device token whose signature and expiry checked out. */
async function deviceAdmitted(
  env: AuthEnv,
  claims: PersonClaims,
  agent: string | null,
  nowMs: number,
): Promise<boolean> {
  if (env.SESSION_INDEX === undefined || env.PERSON_TOKEN_SECRET === undefined) return false;
  const person = devicePerson(claims.email);
  const refusal = claims.id === undefined ? undefined : `${person}\n${claims.id}`;
  if (refusal !== undefined && refusedDevices.has(refusal)) return false;
  const expiresAt = claims.expiresAt * 1000;
  const admitted = await deviceDirectory({ SESSION_INDEX: env.SESSION_INDEX }).admitDevice(
    {
      person,
      ...(claims.id === undefined ? {} : { id: claims.id }),
      expiresAt,
      issuedAt: issuedAtOf(claims),
      ...(agent === null ? {} : { agent }),
      key: await personKeyId(env.PERSON_TOKEN_SECRET),
    },
    nowMs,
  );
  if (!admitted && refusal !== undefined) rememberRefusal(refusal);
  return admitted;
}

/** Verifies the JWT Cloudflare Access adds to every request it lets through. */
export async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  audience: string,
  options: { readonly fetch?: Fetch; readonly now?: number } = {},
): Promise<Authorization> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed Access token" };
  let header: Record<string, unknown> | undefined;
  let claims: Record<string, unknown> | undefined;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = parseJson(base64Url(parts[0]!));
    claims = parseJson(base64Url(parts[1]!));
    signature = base64Url(parts[2]!);
  } catch {
    return { ok: false, reason: "malformed Access token" };
  }
  if (header === undefined || claims === undefined || header.alg !== "RS256") {
    return { ok: false, reason: "malformed Access token" };
  }

  const issuer = `https://${teamDomain}`;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  if (claims.iss !== issuer) return { ok: false, reason: "Access token issuer mismatch" };
  if (!audiences.includes(audience)) return { ok: false, reason: "Access token audience mismatch" };
  if (typeof claims.exp !== "number" || claims.exp <= now) {
    return { ok: false, reason: "Access token expired" };
  }

  const response = await (options.fetch ?? fetch)(`${issuer}/cdn-cgi/access/certs`);
  if (!response.ok) return { ok: false, reason: "Access keys unavailable" };
  const body = (await response.json()) as { keys?: Jwk[] };
  const jwk = body.keys?.find((key) => key.kid === header.kid);
  if (jwk === undefined) return { ok: false, reason: "Access token key unknown" };
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    encoder.encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return { ok: false, reason: "Access token signature invalid" };
  return typeof claims.email === "string" && claims.email !== ""
    ? {
        ok: true,
        via: "access",
        email: claims.email,
        ...(typeof claims.sub === "string" && claims.sub !== "" ? { subject: claims.sub } : {}),
      }
    : { ok: true, via: "access" };
}

/** The cookie Cloudflare Access sets on the application's host after a sign-in. */
const ACCESS_COOKIE = "CF_Authorization";

/** The Access token a `Cookie` header carries, or `null`. */
function accessCookie(header: string | null): string | null {
  for (const pair of (header ?? "").split(";")) {
    const at = pair.indexOf("=");
    if (at > 0 && pair.slice(0, at).trim() === ACCESS_COOKIE) return pair.slice(at + 1).trim();
  }
  return null;
}

/**
 * Whether a browser request came from a page of the origin it is addressed to. A browser names the page's origin on
 * every WebSocket handshake and every cross-origin request; only a same-origin read may leave it out.
 */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null) return request.headers.get("Upgrade")?.toLowerCase() !== "websocket";
  return origin === new URL(request.url).origin;
}

/**
 * Who may call the chat API: a request Cloudflare Access let through, or one carrying the admin token or a device
 * token. With none configured every request is refused, so a deployment that forgot its secrets is closed.
 */
export async function authorize(
  request: Request,
  env: AuthEnv,
  options: { readonly fetch?: Fetch; readonly now?: number } = {},
): Promise<Authorization> {
  if (env.AUTH === "off") return { ok: true, via: "off" };

  const bearer = /^Bearer (.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  // A browser WebSocket cannot set headers, so a script's socket carries the token in the query.
  const presented = bearer ?? new URL(request.url).searchParams.get("token") ?? undefined;
  if (presented !== undefined && env.ADMIN_TOKEN !== undefined && env.ADMIN_TOKEN !== "") {
    if (await sameSecret(presented, env.ADMIN_TOKEN)) return { ok: true, via: "token" };
  }
  if (presented !== undefined) {
    const nowMs = options.now ?? Date.now();
    const person = await verifyPersonToken(
      env.PERSON_TOKEN_SECRET ?? "",
      presented,
      Math.floor(nowMs / 1000),
    );
    if (person !== null) {
      if (!(await deviceAdmitted(env, person, request.headers.get("User-Agent"), nowMs)))
        return { ok: false, reason: DEVICE_SIGNED_OUT };
      return {
        ok: true,
        via: "person",
        email: person.email,
        ...(person.id === undefined
          ? { deviceIssuedAt: issuedAtOf(person) }
          : { device: person.id }),
      };
    }
  }

  // Access adds the header to a request it lets through. On a path it is told to bypass (so that a native app's
  // device token reaches the Worker) it adds none, and a browser still sends the sign-in cookie Access gave it: the
  // same signed token, verified the same way.
  const header = request.headers.get("Cf-Access-Jwt-Assertion");
  const assertion = header ?? accessCookie(request.headers.get("Cookie"));
  // A browser attaches the cookie by itself, also to a request another site's page makes: Access's application cookie
  // is `SameSite=None` unless an admin narrows it, and Access then adds its header to that request as to any other. Such
  // a page cannot read a fetch's answer, but it could hold a WebSocket open, so a sign-in counts only from this origin's
  // own pages, whichever form it arrives in. A bot's page runs in an opaque origin (`Origin: null`) for this reason.
  const named = request.headers.get("Origin");
  const foreign = named !== null && named !== new URL(request.url).origin;
  if (assertion !== null && (header === null ? !sameOrigin(request) : foreign)) {
    return { ok: false, reason: "cross-origin request" };
  }
  if (
    assertion !== null &&
    env.ACCESS_TEAM_DOMAIN !== undefined &&
    env.ACCESS_TEAM_DOMAIN !== "" &&
    env.ACCESS_AUD !== undefined &&
    env.ACCESS_AUD !== ""
  ) {
    return verifyAccessJwt(assertion, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD, options);
  }
  return { ok: false, reason: "authentication required" };
}

/** The header that carries the verified identity to the session. */
export const IDENTITY_HEADER = "x-superagent-identity";

/** The authenticated person for private draft storage, separate from the GitHub execution identity. */
export const DRAFT_PRINCIPAL_HEADER = "x-superagent-draft-principal";

/** The id of the device token the request signed in with, so the session can close its socket when it is revoked. */
export const DEVICE_HEADER = "x-superagent-device";

/**
 * When a device token without an id was issued, in milliseconds, beside `DEVICE_HEADER`: the session holds the person's
 * cutoff against it as the sign-in did, so a token issued after the cutoff keeps its socket.
 */
export const DEVICE_ISSUED_HEADER = "x-superagent-device-issued";

/**
 * A copy of the request for the session: client-sent identity headers are discarded. The admin token can act as a
 * service, but only a signed-in person can own a private draft.
 */
export function withVerifiedIdentity(request: Request, authorization: Authorization): Request {
  const headers = new Headers(request.headers);
  headers.delete(IDENTITY_HEADER);
  headers.delete(DRAFT_PRINCIPAL_HEADER);
  headers.delete(DEVICE_HEADER);
  headers.delete(DEVICE_ISSUED_HEADER);
  if (authorization.ok) {
    if (authorization.deviceIssuedAt !== undefined)
      headers.set(DEVICE_ISSUED_HEADER, String(authorization.deviceIssuedAt));
    if (authorization.via === "person" && authorization.email !== undefined)
      headers.set(
        DEVICE_HEADER,
        authorization.device ?? olderDevicesOf(devicePerson(authorization.email)),
      );
    const identity = authorization.via === "token" ? "admin token" : authorization.email;
    if (identity !== undefined) headers.set(IDENTITY_HEADER, identity);
    if (
      authorization.email !== undefined &&
      (authorization.via === "access" || authorization.via === "person")
    )
      headers.set(DRAFT_PRINCIPAL_HEADER, encodeURIComponent(authorization.email));
  }
  return new Request(request, { headers });
}
