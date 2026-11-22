import { sha256Hex } from "@nimbus-sh/core/_shared/crypto.js";
import { RUNTIME_BLOB_PIECE_BYTES } from "@nimbus-sh/core/runtime/installed-runtimes.js";
import {
  catalogKey,
  fetchBlob,
  fetchCatalog,
  fetchManifest,
} from "@nimbus-sh/worker/runtime/catalog";
import { describe, expect, it } from "vitest";

const hash = (text: string) => sha256Hex(new TextEncoder().encode(text));

async function fixtures(prefix = "") {
  // Workerd's colo cache outlives a repeat of the same test.
  const blob = prefix + "embedded Python fixture " + crypto.randomUUID();
  const runtime = "3.13.14-test";
  const manifestKey = "manifests/cpython-" + runtime + ".json";
  const digest = await hash(blob);
  const file = {
    path: "python.wasm",
    content: "blobs/cpython-" + runtime + "/" + digest + "/python.wasm",
    sha256: digest,
    size: blob.length,
  };
  const manifest = JSON.stringify({
    name: "cpython",
    version: runtime,
    license: "PSF-2.0",
    wasi_namespace: null,
    files: [file],
    entrypoints: [],
  });
  const entry = {
    manifest: manifestKey,
    manifest_sha256: await hash(manifest),
    size_bytes: file.size,
    license: "PSF-2.0",
  };
  const fallback = JSON.stringify({
    version: 1,
    runtimes: { cpython: { default: runtime, versions: { [runtime]: entry } } },
  });
  const fallbackPin = await hash(fallback);
  const assets = new Map([
    [catalogKey(fallbackPin), fallback],
    [manifestKey, manifest],
    [file.content, blob],
  ]);
  const assetReads: string[] = [];
  const assetFetch = async (request: Request) => {
    const key = new URL(request.url).pathname.slice("/_assets/runtime-fallback/".length);
    assetReads.push(key);
    const asset = assets.get(key);
    return asset === undefined ? new Response(null, { status: 404 }) : new Response(asset);
  };
  return {
    assets,
    assetReads,
    blob,
    entry,
    file,
    runtime,
    env: {
      ASSETS: { fetch: assetFetch },
      NIMBUS_RUNTIME_CACHE: {
        get: async () => {
          throw new Error("R2 read unavailable");
        },
      },
      NIMBUS_RUNTIME_CATALOG_SHA256: await hash("separate production catalog"),
      NIMBUS_RUNTIME_FALLBACK_CATALOG_SHA256: fallbackPin,
    },
  };
}

describe("Nimbus runtime asset fallback", () => {
  it("loads and verifies the packaged catalog, manifest and runtime with R2 unavailable", async () => {
    const { env, blob, assetReads, runtime } = await fixtures();
    const catalog = await fetchCatalog(env);
    const version = catalog.runtimes.cpython?.versions[runtime];
    expect(version).toBeDefined();
    const manifest = await fetchManifest(env, version!);
    expect(manifest.files).toHaveLength(1);
    const bytes = await fetchBlob(env, manifest.files[0]!);
    expect(await new Response(bytes).text()).toBe(blob);
    expect(assetReads).toHaveLength(3);
  });

  it("uses the packaged bytes when an opened R2 object stops delivering its body", async () => {
    const { env, blob, file, assetReads } = await fixtures("p".repeat(RUNTIME_BLOB_PIECE_BYTES));
    const firstPiece = new TextEncoder().encode(blob.slice(0, RUNTIME_BLOB_PIECE_BYTES));
    let delivered = false;
    const transportError = new Error("R2 lost the connection");
    const interrupted = new ReadableStream(
      {
        type: "bytes",
        pull(controller) {
          if (!delivered) {
            delivered = true;
            controller.enqueue(firstPiece);
          } else {
            controller.error(transportError);
          }
        },
      },
      { highWaterMark: 0 },
    );
    const unstable = {
      ...env,
      NIMBUS_RUNTIME_CACHE: {
        get: async () => ({
          body: interrupted,
          arrayBuffer: async () => {
            throw transportError;
          },
          text: async () => {
            throw transportError;
          },
        }),
      },
    };
    const catalog = await fetchCatalog(unstable);
    const version = catalog.runtimes.cpython?.versions["3.13.14-test"];
    expect(version).toBeDefined();
    const manifest = await fetchManifest(unstable, version!);
    const bytes = await fetchBlob(unstable, manifest.files[0]!);
    const reader = bytes.getReader();
    const prefix = await reader.read();
    expect(prefix.value?.length).toBe(RUNTIME_BLOB_PIECE_BYTES);
    expect(assetReads).not.toContain(file.content);

    const suffix = await reader.read();
    expect(new TextDecoder().decode(suffix.value)).toBe(blob.slice(RUNTIME_BLOB_PIECE_BYTES));
    expect((await reader.read()).done).toBe(true);
    expect(assetReads.at(-1)).toBe(file.content);
  });

  it("uses the original pin when R2 is healthy", async () => {
    const { env, assetReads, file } = await fixtures();
    const original = { version: 1, runtimes: { [file.sha256]: { default: "1", versions: {} } } };
    const primary = JSON.stringify(original);
    const primaryPin = await hash(primary);
    const get = async (key: string) => {
      if (key !== catalogKey(primaryPin)) return null;
      const response = new Response(primary);
      return {
        body: response.body!,
        arrayBuffer: () => response.arrayBuffer(),
        text: () => response.text(),
      };
    };
    expect(
      await fetchCatalog({
        ...env,
        NIMBUS_RUNTIME_CATALOG_SHA256: primaryPin,
        NIMBUS_RUNTIME_CACHE: { get },
      }),
    ).toEqual(original);
    expect(assetReads).toEqual([]);
  });

  it("rejects a fallback catalog whose bytes do not match its pin", async () => {
    const { env, assets } = await fixtures();
    assets.set(catalogKey(env.NIMBUS_RUNTIME_FALLBACK_CATALOG_SHA256), "tampered catalog");
    await expect(fetchCatalog(env)).rejects.toThrow(
      "Refusing an unverified fallback runtime catalog",
    );
  });

  it("rejects a fallback blob whose bytes do not match the manifest", async () => {
    const { env, assets, file } = await fixtures();
    assets.set(file.content, "tampered Python fixture");
    const bytes = await fetchBlob(env, file);
    await expect(new Response(bytes).text()).rejects.toThrow("sha256 mismatch");
  });
});
