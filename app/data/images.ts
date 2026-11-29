// Image preparation for the composer: the picker, paste, and drag-and-drop, and a draft's images.
import {
  completeImageBytes,
  imagePixels,
  IMAGE_PROBLEMS,
  MAX_IMAGE_SIDE,
  sniffImageBytes,
} from "../shared/image.ts";
import {
  IMAGE_REFUSALS,
  IMAGE_TYPES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  type ImageType,
} from "../shared/protocol.ts";
import type { Args, Result, Sources, Storage, Store } from "../app.contract.d.ts";

// ---- Image preparation (picker, paste, and drag-and-drop).

const MAX_IMAGE_DIMENSION = 1280;

export const imageType = (type: string): ImageType | undefined =>
  IMAGE_TYPES.find((each) => each === type);

const basenameOf = (path: string): string => path.split("/").at(-1) ?? "image";

export const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
};

/**
 * Where a prepared image lives: the app's durable store, not the temporary one. A message's image is read once, when it
 * is sent, but a draft's image outlives the page that attached it, so the bytes wait where a reload cannot sweep them.
 */
const UPLOADS = "app:/data/uploads";

type Shot = Result<"prepareFiles">["shots"][number];
type PreparedImage =
  | ({ readonly ok: true } & Shot)
  | { readonly ok: false; readonly error: string };

const refusedShot = (error: string): PreparedImage => ({ ok: false, error });

/**
 * A shot prepared for sending, or why it cannot be sent. The bytes decide the type, never the file's name or the type
 * the picker reported: one the model takes passes unchanged, and any other image, or one too large, is re-encoded once
 * to a type and size it takes. A file that is not an image at all, or is cut short, is refused here, where it was
 * attached, in plain words.
 */
const prepareSingleImage = async (
  path: string,
  name: string,
  count: number,
  storage: Storage,
): Promise<PreparedImage> => {
  if (count >= MAX_IMAGES_PER_MESSAGE) return refusedShot(IMAGE_REFUSALS.count);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await storage.fs.readFile(path));
  } catch {
    return refusedShot("That file could not be read.");
  }
  const data = toBase64(bytes);
  const kind = sniffImageBytes(data);
  if (kind === undefined) return refusedShot(IMAGE_PROBLEMS.unreadable.refusal);
  const whole = completeImageBytes(data, kind);
  const pixels = imagePixels(data, kind);
  const sendable = imageType(kind);
  const tooLarge =
    pixels === undefined || pixels.width > MAX_IMAGE_SIDE || pixels.height > MAX_IMAGE_SIDE;
  if (whole && !tooLarge && sendable !== undefined && bytes.length <= MAX_IMAGE_BYTES) {
    // The bytes are already what the model takes, so the file is copied rather than re-encoded: the picked one belongs
    // to the picker, and a draft must not point into it.
    const kept = `${UPLOADS}/${crypto.randomUUID()}${sendable === "image/png" ? ".png" : ".jpg"}`;
    try {
      await storage.fs.mkdir(UPLOADS).catch(() => undefined);
      await storage.fs.writeFile(kept, bytes);
      return { ok: true, path: kept, type: sendable, name, bytes: bytes.length };
    } catch {
      // A store that cannot hold the copy still sends the message: the person's file is readable where it lies.
      return { ok: true, path, type: sendable, name, bytes: bytes.length };
    }
  }
  // The image the model gets is the re-encoded one: a smaller picture, in a type it takes, is what the message stores.
  const png = kind === "image/png";
  const to = `${UPLOADS}/${crypto.randomUUID()}${png ? ".png" : ".jpg"}`;
  try {
    await storage.fs.mkdir(UPLOADS).catch(() => undefined);
    const out = await storage.fs.compressImage(path, to, {
      maxDimension: MAX_IMAGE_DIMENSION,
      maxBytes: MAX_IMAGE_BYTES,
      ...(png ? { type: "image/png" as const } : {}),
    });
    return { ok: true, path: out.path, type: out.type, name, bytes: out.size };
  } catch {
    if (!whole || pixels === undefined) return refusedShot(IMAGE_PROBLEMS.broken.refusal);
    if (tooLarge) return refusedShot(IMAGE_PROBLEMS.huge.refusal);
    // A GIF is a type the model reads, so what failed is turning it into the smaller still picture a message carries.
    return refusedShot(sendable === undefined ? IMAGE_REFUSALS.convert : IMAGE_REFUSALS.size);
  }
};

const prepareFiles = async (
  [paths, existingCount, pickedName]: Args<"prepareFiles">,
  _store: Store,
  storage: Storage,
): Promise<Result<"prepareFiles">> => {
  const shots: Result<"prepareFiles">["shots"] = [];
  let error = "";
  let count = existingCount;
  for (const path of paths) {
    const res = await prepareSingleImage(path, pickedName || basenameOf(path), count, storage);
    if (res.ok) {
      shots.push({ path: res.path, type: res.type, name: res.name, bytes: res.bytes });
      count += 1;
    } else if (error === "") {
      error = res.error;
    }
  }
  return { shots, error };
};

export const photosOf = (
  prefix: string,
  images: readonly { readonly type: string; readonly data: string }[],
) =>
  images.map(({ type, data }, idx) => ({
    key: `${prefix}-ph-${idx}`,
    idx,
    src: `data:${type};base64,${data}`,
  }));

export const imagesSources = {
  prepareFiles,
  /**
   * The images a restored draft names, read back from where they wait. One the store no longer holds is left out, so a
   * draft whose file was swept restores as the words it kept.
   */
  readDraftImages: async ([images], _store, storage) => {
    const shots = [];
    for (const image of images) {
      try {
        await storage.fs.stat(image.path);
        shots.push(image);
      } catch {
        // A file that is gone takes no message with it: the draft still restores without it.
      }
    }
    return { shots };
  },
  /** Releases the app's copies. A picker file may still be the only readable copy if storing it failed. */
  forgetShots: async ([paths], _store, storage) => {
    const prefix = `${UPLOADS}/`;
    for (const path of paths) {
      if (path.startsWith(prefix) && /^[\w-]+\.(png|jpe?g)$/i.test(path.slice(prefix.length))) {
        await storage.fs.rm(path).catch(() => undefined);
      }
    }
    return { ok: true, error: "" };
  },
} satisfies Partial<Sources>;
