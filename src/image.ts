/**
 * What an image must be to reach the model: a media type every provider takes inline, with bytes that really are that
 * type. The app checks an image as a person attaches it and the server checks it again before storing it, so a bad
 * image is refused in plain words where it was attached. A request checks the images it carries once more: an image an
 * earlier version stored is converted where its bytes allow and dropped with a note where they do not, so a stored
 * image the model cannot read never fails a run. The App and the Worker use the same checks.
 */

import { base64Length, decodeBase64 } from "./base64.ts";

/** The image types the App picker offers before it needs a conversion. */
const PICKER_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** GIF is available to the model's inline input as well. */
const MODEL_IMAGE_TYPES = [...PICKER_IMAGE_TYPES, "image/gif"] as const;
export type ModelImageType = (typeof MODEL_IMAGE_TYPES)[number];

export const pickerImageType = (type: string): ModelImageType | undefined =>
  PICKER_IMAGE_TYPES.find((each) => each === type);

export const isModelImageType = (type: string): type is ModelImageType =>
  MODEL_IMAGE_TYPES.some((each) => each === type);

/** An image a person attached to a message: its type, and its bytes in base64. */
export type PromptImage = {
  readonly type: ModelImageType;
  readonly data: string;
};

/**
 * What one message may carry: a Durable Object's row and a socket frame are not a file host. Four images of 256 KB are
 * a phone's photo downscaled by the app, and 512 KB in all keeps a message's entry under the storage's row limit.
 */
export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_MESSAGE_IMAGE_BYTES = 512 * 1024;

/** Why an image cannot be sent, in a person's words: the server's refusal is the one the app shows. */
export const IMAGE_REFUSALS = {
  type: "An image must be a PNG, JPEG, WebP or GIF.",
  size: `An image can be at most ${MAX_IMAGE_BYTES / 1024} KB.`,
  total: `The images of one message can be at most ${MAX_MESSAGE_IMAGE_BYTES / 1024} KB in all.`,
  count: `A message can carry at most ${MAX_IMAGES_PER_MESSAGE} images.`,
  convert: "That image could not be turned into a PNG, JPEG or WebP.",
} as const;

/**
 * The widest and tallest image the model reads, in pixels. The app scales a picture a person attaches to fit, so this
 * bound is what stops a stored or foreign image that is mostly one colour, and so small in bytes, from being refused
 * by a provider inside a run.
 */
export const MAX_IMAGE_SIDE = 8000;

/**
 * What is wrong with an image, in a person's words (`refusal`, shown where they attach it) and in the note a request
 * carries in its place (`note`), so the model is never told it saw an image that was not sent.
 */
export const IMAGE_PROBLEMS = {
  unreadable: {
    refusal: "That file is not a PNG, JPEG, WebP or GIF image.",
    note: "it is not a PNG, JPEG, WebP or GIF image",
  },
  broken: {
    refusal: "That image is damaged or cut short.",
    note: "it is damaged or cut short",
  },
  animated: {
    refusal: "That image is an animation, and the model reads still images only.",
    note: "it is an animation, and only still images are read",
  },
  huge: {
    refusal: `That image is larger than ${MAX_IMAGE_SIDE} by ${MAX_IMAGE_SIDE} pixels: make it smaller.`,
    note: `it is larger than ${MAX_IMAGE_SIDE} by ${MAX_IMAGE_SIDE} pixels`,
  },
} as const;

export type ImageProblem = keyof typeof IMAGE_PROBLEMS;

/** The text a request carries in place of an image it does not send. */
export const imageDroppedNote = (note: string): string => `[An image was not sent: ${note}.]`;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether `data` is a multiple of four base64 characters, the only form decoded here. */
const base64Shape = (data: string): boolean => data.length > 0 && data.length % 4 === 0;

/** The first `count` bytes `data` carries, or `undefined` when it is not base64. A signature is read this way. */
function headOf(data: string, count = 32): Uint8Array | undefined {
  if (!base64Shape(data)) return undefined;
  try {
    return decodeBase64(data.slice(0, Math.min(data.length, base64Length(count))));
  } catch {
    return undefined;
  }
}

/** The last `count` bytes `data` carries, or `undefined` when it is not base64. A container's end is read this way. */
function tailOf(data: string, count = 32): Uint8Array | undefined {
  if (!base64Shape(data)) return undefined;
  try {
    return decodeBase64(data.slice(data.length - Math.min(data.length, base64Length(count))));
  } catch {
    return undefined;
  }
}

/** Every byte `data` carries, or `undefined` when it is not base64. */
function bytesOf(data: string): Uint8Array | undefined {
  if (!base64Shape(data)) return undefined;
  try {
    return decodeBase64(data);
  } catch {
    return undefined;
  }
}

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  bytes.length >= magic.length && magic.every((byte, at) => bytes[at] === byte);

const asciiAt = (bytes: Uint8Array, at: number, text: string): boolean =>
  bytes.length >= at + text.length &&
  [...text].every((character, offset) => bytes[at + offset] === character.charCodeAt(0));

const uint32BE = (bytes: Uint8Array, at: number): number =>
  (bytes[at] ?? 0) * 0x1000000 +
  ((bytes[at + 1] ?? 0) << 16) +
  ((bytes[at + 2] ?? 0) << 8) +
  (bytes[at + 3] ?? 0);

const uint32LE = (bytes: Uint8Array, at: number): number =>
  (bytes[at] ?? 0) +
  ((bytes[at + 1] ?? 0) << 8) +
  ((bytes[at + 2] ?? 0) << 16) +
  (bytes[at + 3] ?? 0) * 0x1000000;

const uint16BE = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] ?? 0) << 8) + (bytes[at + 1] ?? 0);

const uint16LE = (bytes: Uint8Array, at: number): number =>
  (bytes[at] ?? 0) + ((bytes[at + 1] ?? 0) << 8);

/**
 * The width and height an image declares in its header, without decoding the picture: PNG's IHDR, GIF's screen, a WebP's
 * VP8, VP8L or VP8X chunk, a JPEG's first frame header.
 */
export function imagePixels(
  data: string,
  type: ModelImageType,
): { readonly width: number; readonly height: number } | undefined {
  const bytes = bytesOf(data);
  if (bytes === undefined) return undefined;
  switch (type) {
    case "image/png":
      return bytes.length < 24
        ? undefined
        : { width: uint32BE(bytes, 16), height: uint32BE(bytes, 20) };
    case "image/gif":
      return bytes.length < 10
        ? undefined
        : { width: uint16LE(bytes, 6), height: uint16LE(bytes, 8) };
    case "image/webp": {
      if (bytes.length < 30) return undefined;
      if (asciiAt(bytes, 12, "VP8 "))
        return { width: uint16LE(bytes, 26) & 0x3fff, height: uint16LE(bytes, 28) & 0x3fff };
      if (asciiAt(bytes, 12, "VP8L")) {
        const bits = uint32LE(bytes, 21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      if (asciiAt(bytes, 12, "VP8X")) {
        const at = (offset: number): number =>
          uint16LE(bytes, offset) + ((bytes[offset + 2] ?? 0) << 16);
        return { width: at(24) + 1, height: at(27) + 1 };
      }
      return undefined;
    }
    case "image/jpeg": {
      for (let at = 2; at + 9 <= bytes.length;) {
        if (bytes[at] !== 0xff) return undefined;
        const marker = bytes[at + 1] ?? 0;
        // Padding before a marker is not a marker of its own.
        if (marker === 0xff) {
          at += 1;
          continue;
        }
        // The frame headers, SOF0 to SOF15, except DHT, JPG and DAC, which share their range.
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          return { width: uint16BE(bytes, at + 7), height: uint16BE(bytes, at + 5) };
        }
        at += 2 + uint16BE(bytes, at + 2);
      }
      return undefined;
    }
  }
}

/** The model image type the bytes of `data` are, read from its signature; `undefined` when it is not one. */
export function sniffImageBytes(data: string): ModelImageType | undefined {
  const head = headOf(data);
  if (head === undefined) return undefined;
  if (startsWith(head, PNG_SIGNATURE)) return "image/png";
  // `FF D8 FF F7` opens a JPEG whose extension (JPG) no provider reads.
  if (startsWith(head, [0xff, 0xd8, 0xff])) return head[3] === 0xf7 ? undefined : "image/jpeg";
  if (asciiAt(head, 0, "GIF87a") || asciiAt(head, 0, "GIF89a")) return "image/gif";
  if (asciiAt(head, 0, "RIFF") && asciiAt(head, 8, "WEBP")) return "image/webp";
  return undefined;
}

/**
 * Whether `data` runs to the end of its container. A short image is one a provider refuses, so it is no more sendable
 * than one of another type.
 */
export function completeImageBytes(data: string, type: ModelImageType): boolean {
  switch (type) {
    case "image/png": {
      const tail = tailOf(data, 16);
      // The last eight bytes are the IEND chunk's type and its CRC, so a PNG that ends anywhere else was cut short.
      return tail !== undefined && asciiAt(tail, tail.length - 8, "IEND");
    }
    case "image/jpeg": {
      const tail = tailOf(data, 32);
      if (tail === undefined) return false;
      // An end of image marker; a little trailing data after it does not make the picture unreadable.
      for (let at = tail.length - 2; at >= 0; at -= 1) {
        if (tail[at] === 0xff && tail[at + 1] === 0xd9) return true;
      }
      return false;
    }
    case "image/webp": {
      const head = headOf(data);
      const size = head === undefined || head.length < 8 ? undefined : uint32LE(head, 4);
      // The RIFF size counts every byte after its own eight.
      return size !== undefined && base64Length(size + 8) === data.length;
    }
    case "image/gif": {
      const tail = tailOf(data, 8);
      return tail !== undefined && tail[tail.length - 1] === 0x3b;
    }
  }
}

/**
 * Whether the image moves. A GIF's frames are what providers take as one of its formats, so only a PNG carrying
 * `acTL` (APNG) and a WebP carrying an animation chunk are animations no provider reads as a still picture.
 */
export function animatedImageBytes(data: string, type: ModelImageType): boolean {
  if (type === "image/gif" || type === "image/jpeg") return false;
  if (type === "image/webp") {
    const head = headOf(data);
    return (
      head !== undefined &&
      (asciiAt(head, 12, "ANIM") ||
        asciiAt(head, 12, "ANMF") ||
        (asciiAt(head, 12, "VP8X") && ((head[20] ?? 0) & 0x02) === 0x02))
    );
  }
  // A PNG's chunks: `acTL` before the first `IDAT` makes it an APNG.
  const bytes = bytesOf(data);
  if (bytes === undefined) return false;
  for (let at = PNG_SIGNATURE.length; at + 8 <= bytes.length;) {
    if (asciiAt(bytes, at + 4, "acTL")) return true;
    if (asciiAt(bytes, at + 4, "IDAT")) return false;
    const next = at + 8 + uint32BE(bytes, at) + 4;
    if (next <= at || next > bytes.length) return false;
    at = next;
  }
  return false;
}

/** What checking an image found: the type and bytes to send, or what is wrong with it. */
export type ImageCheck =
  | {
      readonly ok: true;
      readonly type: ModelImageType;
      readonly data: string;
      /** The bytes are another type the model takes than the image claimed: send them as what they are. */
      readonly converted: boolean;
    }
  | { readonly ok: false; readonly problem: ImageProblem };

/**
 * An image checked against what the model takes: the bytes must be one of its formats, run whole, and hold one picture,
 * whatever type the image claims. A type that disagrees with the bytes is corrected, once, to the type they are.
 */
export function checkPromptImage(image: {
  readonly type: string;
  readonly data: string;
}): ImageCheck {
  const type = sniffImageBytes(image.data);
  if (type === undefined) return { ok: false, problem: "unreadable" };
  if (!completeImageBytes(image.data, type)) return { ok: false, problem: "broken" };
  if (animatedImageBytes(image.data, type)) return { ok: false, problem: "animated" };
  const pixels = imagePixels(image.data, type);
  // A complete image declares its size; one that does not is not a picture a provider could read either.
  if (pixels === undefined) return { ok: false, problem: "broken" };
  if (pixels.width > MAX_IMAGE_SIDE || pixels.height > MAX_IMAGE_SIDE) {
    return { ok: false, problem: "huge" };
  }
  return { ok: true, type, data: image.data, converted: type !== image.type };
}
