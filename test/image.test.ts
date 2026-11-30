import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  animatedImageBytes,
  checkPromptImage,
  completeImageBytes,
  imageDroppedNote,
  imagePixels,
  isModelImageType,
  IMAGE_PROBLEMS,
  MAX_IMAGE_SIDE,
  pickerImageType,
  sniffImageBytes,
} from "../src/image.ts";
import { checkedMessages } from "../src/image-guard.ts";

/** A 1 by 1 PNG, the image the chat suite sends. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mOQs6kAAAFOANMiZ19PAAAAAElFTkSuQmCC";
/** An 8 by 8 blue JPEG. */
const JPEG =
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAL+Lf//Z";
/** An 8 by 8 blue WebP. */
const WEBP =
  "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoIAAgAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==";
/** The app's 4 by 4 still GIF fixture. */
const GIF = "R0lGODdhBAAEAIAAAB4AgP///ywAAAAABAAEAAACC4SPqcvtD6OclAAAADs=";

const bytesOf = (data: string): number[] => [...atob(data)].map((c) => c.charCodeAt(0));
const base64Of = (bytes: readonly number[]): string =>
  btoa(bytes.map((byte) => String.fromCharCode(byte)).join(""));

/** `data` with `chunk` (a length, a type and a payload) put in after its signature and IHDR. */
const withPngChunk = (data: string, type: string, payload: readonly number[]): string => {
  const bytes = bytesOf(data);
  const at = 8 + 8 + 13 + 4;
  const length = [0, 0, 0, payload.length];
  const chunk = [...length, ...[...type].map((c) => c.charCodeAt(0)), ...payload, 0, 0, 0, 0];
  return base64Of([...bytes.slice(0, at), ...chunk, ...bytes.slice(at)]);
};

describe("what an image must be to reach the model", () => {
  it("offers PNG, JPEG and WebP in the picker and retains GIF for model input", () => {
    const picked = ["image/png", "image/jpeg", "image/webp"];
    expect(picked.map(pickerImageType)).toEqual(picked);
    expect(pickerImageType("image/gif")).toBeUndefined();
    expect(isModelImageType("image/gif")).toBe(true);
    expect(isModelImageType("image/avif")).toBe(false);
  });

  it("reads the type from the bytes, and finds none in a file that is not an image", () => {
    expect(sniffImageBytes(PNG)).toBe("image/png");
    expect(sniffImageBytes(JPEG)).toBe("image/jpeg");
    expect(sniffImageBytes(WEBP)).toBe("image/webp");
    expect(sniffImageBytes(GIF)).toBe("image/gif");
    // Words with a .png name are still words, and data that is not base64 is nothing at all.
    expect(sniffImageBytes(btoa("These are words, not a picture."))).toBeUndefined();
    expect(sniffImageBytes("not base64")).toBeUndefined();
  });

  it("passes each type the model takes unchanged, and takes the type it finds over the one it was given", () => {
    for (const [data, type] of [
      [PNG, "image/png"],
      [JPEG, "image/jpeg"],
      [WEBP, "image/webp"],
      [GIF, "image/gif"],
    ] as const) {
      expect(checkPromptImage({ type, data })).toEqual({
        ok: true,
        type,
        data,
        converted: false,
      });
    }
    // A JPEG named a PNG is sent as the JPEG it is: that label was what a provider refused, and it costs no re-encoding.
    expect(checkPromptImage({ type: "image/png", data: JPEG })).toEqual({
      ok: true,
      type: "image/jpeg",
      data: JPEG,
      converted: true,
    });
    // The corrected image checks again without converting, so nothing converts it twice.
    expect(checkPromptImage({ type: "image/jpeg", data: JPEG })).toMatchObject({
      converted: false,
    });
  });

  it("refuses bytes that are no image, and an image cut short, in plain words", () => {
    expect(
      checkPromptImage({ type: "image/png", data: btoa("A text file named photo.png") }),
    ).toEqual({ ok: false, problem: "unreadable" });
    const cut = PNG.slice(0, 64);
    expect(sniffImageBytes(cut)).toBe("image/png");
    expect(completeImageBytes(cut, "image/png")).toBe(false);
    expect(checkPromptImage({ type: "image/png", data: cut })).toEqual({
      ok: false,
      problem: "broken",
    });
    expect(IMAGE_PROBLEMS.broken.refusal).toBe("That image is damaged or cut short.");
    expect(imageDroppedNote(IMAGE_PROBLEMS.broken.note)).toBe(
      "[An image was not sent: it is damaged or cut short.]",
    );
  });

  it("refuses an image larger than the model reads, though its bytes fit", () => {
    // A 20000 by 20000 PNG is mostly one colour: small in bytes, and larger than any provider reads.
    const bytes = bytesOf(PNG);
    bytes.splice(16, 8, 0, 0, 0x4e, 0x20, 0, 0, 0x4e, 0x20);
    const data = base64Of(bytes);
    expect(imagePixels(data, "image/png")).toEqual({ width: 20_000, height: 20_000 });
    expect(MAX_IMAGE_SIDE).toBe(8000);
    expect(checkPromptImage({ type: "image/png", data })).toEqual({ ok: false, problem: "huge" });
    // The pictures a person attaches are scaled to fit, so each of the four types declares a readable size.
    expect(imagePixels(JPEG, "image/jpeg")).toEqual({ width: 8, height: 8 });
    expect(imagePixels(WEBP, "image/webp")).toEqual({ width: 8, height: 8 });
    expect(imagePixels(GIF, "image/gif")).toEqual({ width: 4, height: 4 });
  });

  it("refuses an animation no provider reads as a still picture, and sends an animated GIF as a GIF", () => {
    const apng = withPngChunk(PNG, "acTL", [0, 0, 0, 1, 0, 0, 0, 0]);
    expect(sniffImageBytes(apng)).toBe("image/png");
    expect(animatedImageBytes(apng, "image/png")).toBe(true);
    expect(checkPromptImage({ type: "image/png", data: apng })).toEqual({
      ok: false,
      problem: "animated",
    });
    // A GIF's frames are its format: a provider takes it as it is.
    expect(animatedImageBytes(GIF, "image/gif")).toBe(false);
    expect(checkPromptImage({ type: "image/gif", data: GIF })).toMatchObject({ ok: true });
  });
});

describe("the images a request carries", () => {
  const user = (content: Message extends never ? never : unknown): Message =>
    ({ role: "user", content, timestamp: 1 }) as Message;

  it("leaves a request of images the model reads as it is", () => {
    expect(
      checkedMessages([
        user([
          { type: "text", text: "What is this?" },
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "image", data: JPEG, mimeType: "image/jpeg" },
        ]),
      ]),
    ).toBeUndefined();
  });

  it("drops an image the model cannot read, with a note saying so in its place", () => {
    const checked = checkedMessages([
      user([
        { type: "text", text: "Look at this" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        { type: "text", text: "and this one" },
        { type: "image", data: PNG.slice(0, 64), mimeType: "image/png" },
      ]),
    ]);
    expect(checked?.[0]?.content).toEqual([
      { type: "text", text: "Look at this" },
      { type: "text", text: "[An image was not sent: it is not a PNG, JPEG, WebP or GIF image.]" },
      { type: "text", text: "and this one" },
      { type: "text", text: "[An image was not sent: it is damaged or cut short.]" },
    ]);
  });

  it("corrects a label the bytes disagree with, and leaves the model's own messages alone", () => {
    const checked = checkedMessages([
      user([{ type: "image", data: JPEG, mimeType: "image/png" }]),
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "image", data: PNG, mimeType: "image/png" }],
        isError: false,
        timestamp: 2,
      },
    ]);
    expect(checked?.[0]?.content).toEqual([{ type: "image", data: JPEG, mimeType: "image/jpeg" }]);
    // The tool result already checks, so only the user message changed.
    expect(checked?.[1]?.content).toEqual([{ type: "image", data: PNG, mimeType: "image/png" }]);
  });
});
