import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  base64Length,
  decodeBase64,
  decodeBase64Url,
  encodeBase64,
  encodeBase64Url,
} from "../src/base64.ts";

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

describe("standard Base64 bytes", () => {
  it("encodes only the requested view, with the padded length used by the frame limit", () => {
    const backing = Uint8Array.from({ length: 65_540 }, (_, index) => index % 256);
    for (const bytes of [
      backing.subarray(3, 3),
      backing.subarray(251, 253),
      backing.subarray(3, 65_540),
    ]) {
      const expected = Buffer.from(bytes).toString("base64");

      expect(encodeBase64(bytes)).toBe(expected);
      expect(base64Length(bytes.length)).toBe(expected.length);
      expect(decodeBase64(expected)).toEqual(bytes);
    }
    expect(encodeBase64(Uint8Array.of(0xfb, 0xff))).toBe("+/8=");
  });

  it("rejects invalid input for both alphabets", () => {
    expect(() => decodeBase64("!")).toThrow();
    expect(() => decodeBase64Url("!")).toThrow();
  });
});
