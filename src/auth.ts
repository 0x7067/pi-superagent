/** What the Worker needs to decide who may use the chat API. */
export type AuthEnv = {
  /** `"off"` disables the check; for tests and local development only. */
  readonly AUTH?: string;
  /** Bearer token for scripts and service calls. */
  readonly ADMIN_TOKEN?: string;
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
      readonly via: "off" | "token" | "access";
      /** Who Cloudflare Access signed in; a service token has none. */
      readonly email?: string;
    }
  | { readonly ok: false; readonly reason: string };

type Jwk = JsonWebKey & { readonly kid?: string };

const encoder = new TextEncoder();

/** Compares two secrets in time that does not depend on where they differ. */
async function sameSecret(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all(
    [left, right].map((value) => crypto.subtle.digest("SHA-256", encoder.encode(value))),
  );
  const x = new Uint8Array(a!);
  const y = new Uint8Array(b!);
  let difference = 0;
  for (let index = 0; index < x.length; index++) difference |= x[index]! ^ y[index]!;
  return difference === 0;
}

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
    ? { ok: true, via: "access", email: claims.email }
    : { ok: true, via: "access" };
}

/**
 * Who may call the chat API: a request Cloudflare Access let through, or one carrying the admin token. With neither
 * configured every request is refused, so a deployment that forgot its secrets is closed.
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

  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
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

/**
 * A copy of the request for the session: any client-sent identity header is dropped, then the verified one is set:
 * the Access email, or `admin token` when the token authorized it.
 */
export function withVerifiedIdentity(request: Request, authorization: Authorization): Request {
  const headers = new Headers(request.headers);
  headers.delete(IDENTITY_HEADER);
  if (authorization.ok) {
    const identity = authorization.via === "token" ? "admin token" : authorization.email;
    if (identity !== undefined) headers.set(IDENTITY_HEADER, identity);
  }
  return new Request(request, { headers });
}
