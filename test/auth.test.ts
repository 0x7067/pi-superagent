import { describe, expect, it } from "vitest";
import { authorize, type Fetch } from "../src/auth.ts";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag";
const NOW = 1_800_000_000_000;

const encode = (value: object | ArrayBuffer): string => {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

/** Signs tokens as Cloudflare Access does and serves the matching public key. */
async function accessIssuer() {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = {
    ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey),
    kid: "key-1",
  };
  const sign = async (claims: object): Promise<string> => {
    const body = `${encode({ alg: "RS256", kid: "key-1" })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(body),
    );
    return `${body}.${encode(signature)}`;
  };
  const certs: Fetch = async (input) => {
    expect(String(input)).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    return Response.json({ keys: [jwk] });
  };
  return { sign, certs };
}

const request = (headers: Record<string, string> = {}, query = "") =>
  new Request(`https://agent.example/api/sessions${query}`, { method: "POST", headers });

describe("chat API authorization", () => {
  it("refuses every request when nothing is configured", async () => {
    expect(await authorize(request(), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
    expect(await authorize(request({ Authorization: "Bearer anything" }), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });

  it("accepts the admin token as a bearer header or a socket query, and refuses a wrong one", async () => {
    const env = { ADMIN_TOKEN: "s3cret" };
    expect(await authorize(request({ Authorization: "Bearer s3cret" }), env)).toEqual({
      ok: true,
      via: "token",
    });
    expect(await authorize(request({}, "?token=s3cret"), env)).toEqual({ ok: true, via: "token" });
    expect(await authorize(request({ Authorization: "Bearer s3cres" }), env)).toEqual({
      ok: false,
      reason: "authentication required",
    });
    expect(await authorize(request(), env)).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });

  it("accepts a request Cloudflare Access signed for this application", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const token = await sign({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 });

    expect(
      await authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, {
        fetch: certs,
        now: NOW,
      }),
    ).toEqual({ ok: true, via: "access" });
  });

  it("reports who Cloudflare Access signed in", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const token = await sign({
      iss: `https://${TEAM}`,
      aud: [AUD],
      exp: NOW / 1000 + 60,
      email: "alice@example.com",
    });

    expect(
      await authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, {
        fetch: certs,
        now: NOW,
      }),
    ).toEqual({ ok: true, via: "access", email: "alice@example.com" });
  });

  it("refuses Access tokens that are expired, for another application, from another team, or tampered with", async () => {
    const { sign, certs } = await accessIssuer();
    const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const check = async (token: string) =>
      authorize(request({ "Cf-Access-Jwt-Assertion": token }), env, { fetch: certs, now: NOW });
    const valid = { iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 };

    expect(await check(await sign({ ...valid, exp: NOW / 1000 - 1 }))).toEqual({
      ok: false,
      reason: "Access token expired",
    });
    expect(await check(await sign({ ...valid, aud: ["other-app"] }))).toEqual({
      ok: false,
      reason: "Access token audience mismatch",
    });
    expect(await check(await sign({ ...valid, iss: "https://evil.cloudflareaccess.com" }))).toEqual(
      {
        ok: false,
        reason: "Access token issuer mismatch",
      },
    );
    const [header, , signature] = (await sign(valid)).split(".");
    const forged = `${header}.${encode({ ...valid, exp: NOW / 1000 + 9999 })}.${signature}`;
    expect(await check(forged)).toEqual({ ok: false, reason: "Access token signature invalid" });
    expect(await check("not-a-jwt")).toEqual({ ok: false, reason: "malformed Access token" });
  });

  it("ignores an Access header while Access is not configured", async () => {
    const { sign } = await accessIssuer();
    const token = await sign({ iss: `https://${TEAM}`, aud: [AUD], exp: NOW / 1000 + 60 });
    expect(await authorize(request({ "Cf-Access-Jwt-Assertion": token }), {})).toEqual({
      ok: false,
      reason: "authentication required",
    });
  });
});
