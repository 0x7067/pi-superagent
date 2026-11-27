import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { decodeBase64Url, encodeBase64Url } from "../src/base64url.ts";

describe("stored base64url values", () => {
  it("uses the same unpadded URL-safe encoding for both short tokens and large ciphertexts", () => {
    expect(encodeBase64Url(Uint8Array.of(0xfb, 0xff))).toBe("-_8");
    const bytes = Uint8Array.from({ length: 256 * 513 + 1 }, (_, index) => index % 256);
    const expected = Buffer.from(bytes).toString("base64url");

    expect(encodeBase64Url(bytes)).toBe(expected);
    expect(decodeBase64Url(expected)).toEqual(bytes);
  });

  it("accepts valid input with padding", () => {
    expect(decodeBase64Url("-_8=")).toEqual(Uint8Array.of(0xfb, 0xff));
  });
});
