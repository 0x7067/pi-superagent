/**
 * The workspace's secrets at rest: a connector's token, a vault login's password, a TOTP seed. Each is sealed with
 * AES-256-GCM under a key the Worker derives from its `SECRETS_KEY` secret, so what the session's storage holds is
 * ciphertext, and a copy of that storage without the Worker's secret opens nothing. Every sealed value is bound to the
 * record it belongs to (`aad`, AES-GCM's additional data): a ciphertext moved to another record or workspace fails to
 * open instead of signing someone else's request.
 *
 * Nothing here runs on the computer or reaches a model: the host opens a secret on the way out (a request it signs, a
 * form it fills) and drops it.
 */

/** The Worker's secret is not set: nothing is stored, and the person is told so. */
export class SecretsUnavailable extends Error {
  constructor() {
    super("Set the Worker secret SECRETS_KEY to keep credentials in this workspace");
  }
}

/** A secret that was sealed for another record, another workspace or another key. */
export class SecretUnreadable extends Error {}

/** Seals and opens the workspace's secrets. */
export interface SecretBox {
  /** Whether the Worker's secret is set, so a credential can be kept at all. */
  readonly ready: boolean;
  seal(aad: string, plaintext: string): Promise<string>;
  open(aad: string, sealed: string): Promise<string>;
}

const VERSION = "v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const base64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const fromBase64url = (text: string): Uint8Array => {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

/**
 * The box of a workspace: `secret` is the Worker's `SECRETS_KEY`, and `workspace` names the session, so the same
 * Worker secret yields a different key per workspace (HKDF-SHA-256, info `pi-superagent secrets v1`).
 */
export function secretBox(secret: string | undefined, workspace: string): SecretBox {
  let key: Promise<CryptoKey> | undefined;
  const derive = (): Promise<CryptoKey> => {
    if (secret === undefined || secret === "") return Promise.reject(new SecretsUnavailable());
    key ??= (async () => {
      const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
        "deriveKey",
      ]);
      return crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: encoder.encode(workspace),
          info: encoder.encode("pi-superagent secrets v1"),
        },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    return key;
  };
  return {
    ready: secret !== undefined && secret !== "",
    async seal(aad, plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
        await derive(),
        encoder.encode(plaintext),
      );
      return `${VERSION}.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
    },
    async open(aad, sealed) {
      const [version, iv, body] = sealed.split(".");
      if (version !== VERSION || iv === undefined || body === undefined)
        throw new SecretUnreadable("The stored secret is in a form this Worker cannot read");
      try {
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: fromBase64url(iv), additionalData: encoder.encode(aad) },
          await derive(),
          fromBase64url(body),
        );
        return decoder.decode(plain);
      } catch (error) {
        if (error instanceof SecretsUnavailable) throw error;
        throw new SecretUnreadable(
          "The stored secret does not open with this Worker's SECRETS_KEY: it was changed, or the record was moved",
        );
      }
    },
  };
}

/** A short random id for a record: 16 hex digits, with a prefix that says what it names. */
export const recordId = (prefix: string): string =>
  `${prefix}_${[...crypto.getRandomValues(new Uint8Array(8))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
