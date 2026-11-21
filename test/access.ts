import { expect } from "vitest";
import type { Fetch } from "../src/auth.ts";

/** Base64url of a JSON value or of raw bytes, as a JWT's parts and a device token's are written. */
export const encode = (value: object | ArrayBuffer): string => {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

/** Signs tokens as Cloudflare Access of `team` does, and serves the matching public key as its certs endpoint. */
export async function accessIssuer(team = "team.cloudflareaccess.com") {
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
    expect(String(input)).toBe(`https://${team}/cdn-cgi/access/certs`);
    return Response.json({ keys: [jwk] });
  };
  return { sign, certs };
}
