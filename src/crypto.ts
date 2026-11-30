const encoder = new TextEncoder();

export const hex = (value: ArrayBuffer | Uint8Array): string => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const sha256 = (value: string | ArrayBuffer): Promise<ArrayBuffer> =>
  crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : value);

export const sha256Hex = async (value: string | ArrayBuffer): Promise<string> =>
  hex(await sha256(value));

export const randomHex = (size: number): string =>
  hex(crypto.getRandomValues(new Uint8Array(size)));

const HMAC = "HMAC";

const hmacSha256Key = (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: HMAC, hash: "SHA-256" }, false, [
    usage,
  ]);

export async function hmacSha256(
  secret: string,
  message: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await hmacSha256Key(secret, "sign");
  return new Uint8Array(await crypto.subtle.sign(HMAC, key, encoder.encode(message)));
}

export async function verifyHmacSha256(
  secret: string,
  message: string,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const key = await hmacSha256Key(secret, "verify");
  return crypto.subtle.verify(HMAC, key, signature, encoder.encode(message));
}

/** Compare fixed-length digests without returning early at the first mismatch. */
export async function sameSecret(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(left), sha256(right)]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < x.length; index++) difference |= x[index]! ^ y[index]!;
  return difference === 0;
}
