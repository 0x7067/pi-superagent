// The workspace's settings a person sets from the app: its weekly pool of model spend (src/model-spend.ts), and the
// settings document with its spend ceiling and mute (src/settings.ts). Both are the workspace's, kept in the object's
// storage, and obeyed at once.
import type { SpendUsage } from "../model-spend.ts";
import {
  parseSettings,
  readSettings,
  SETTINGS_KEYS,
  type SettingsDocument,
  settingsKeysOf,
} from "../settings.ts";
import type { SessionHost } from "./host.ts";

/**
 * The workspace's settings, as a person set them. The key is the one a repository's config override was kept under: an
 * override stored before settings moved to the workspace holds them already, and its other keys are not read.
 */
const SETTINGS = "config-override";
/** The workspace's weekly pool of model spend, as a person set it. */
const SPEND_POOL = "spend-pool";

/** The weekly pool a person set, kept in the workspace rather than in a repository. */
type SpendPool = { readonly usd: number; readonly by: string; readonly at: number };

/** The most a weekly pool may be, so a typo of a few digits is refused rather than lifting every limit. */
const MAX_WEEKLY_POOL_USD = 100_000;

/** The one line a person's change of a workspace's settings writes. */
const settingsSetLine = (by: string, keys: readonly string[]): string =>
  `Workspace settings set by ${by}: ${keys.join(", ")}.`;

const settingsClearedLine = (by: string): string =>
  `Workspace settings cleared by ${by}: no spend ceiling and no mute.`;

/** The workspace's settings as a person set them; absent while they set none. */
export const storedSettings = (
  storage: DurableObjectStorage,
): Promise<SettingsDocument | undefined> => storage.get<SettingsDocument>(SETTINGS);

/** The weekly pool a person set, in US dollars; absent while there is none. */
export const storedSpendPool = async (storage: DurableObjectStorage): Promise<number | undefined> =>
  (await storage.get<SpendPool>(SPEND_POOL))?.usd;

/** The week's spend against the workspace's pool, and who set the pool and when. */
export async function spendView(
  host: SessionHost,
): Promise<SpendUsage & { readonly pool?: { readonly by: string; readonly at: number } }> {
  host.refuseErased();
  const pool = await host.storage.get<SpendPool>(SPEND_POOL);
  return {
    ...host.agent.spend.usage(),
    ...(pool === undefined ? {} : { pool: { by: pool.by, at: pool.at } }),
  };
}

/**
 * Sets the workspace's weekly pool, or clears it with `undefined`. It is the workspace's, not a repository's, so it is
 * kept here; the watch enforces it at once, as it does a lowered daily ceiling.
 */
export async function setSpendPool(
  host: SessionHost,
  input: { readonly usd: number | undefined; readonly by: string },
): Promise<{ ok: true; spend: SpendUsage } | { ok: false; error: string }> {
  host.refuseErased();
  if (
    input.usd !== undefined &&
    (!Number.isFinite(input.usd) || input.usd < 0 || input.usd > MAX_WEEKLY_POOL_USD)
  ) {
    return {
      ok: false,
      error: `the weekly pool must be a number of US dollars from 0 to ${MAX_WEEKLY_POOL_USD}`,
    };
  }
  if (input.usd === undefined) await host.storage.delete(SPEND_POOL);
  else {
    const pool: SpendPool = { usd: input.usd, by: input.by, at: Date.now() };
    await host.storage.put(SPEND_POOL, pool);
  }
  host.agent.spend.pool(input.usd);
  return { ok: true, spend: host.agent.spend.usage() };
}

/**
 * The workspace's settings, as the app shows and edits them: the keys it may hold, and the document in force. The keys
 * stand where a repository's file keys stood, so the app reads both shapes one way.
 */
export async function configView(host: SessionHost): Promise<{
  readonly file: { readonly keys: readonly string[] };
  readonly override?: {
    readonly text: string;
    readonly by: string;
    readonly at: number;
    readonly keys: readonly string[];
  };
}> {
  host.refuseErased();
  const stored = await storedSettings(host.storage);
  return {
    file: { keys: SETTINGS_KEYS },
    ...(stored === undefined
      ? {}
      : {
          override: {
            text: stored.text,
            by: stored.by,
            at: stored.at,
            keys: settingsKeysOf(stored.text),
          },
        }),
  };
}

/** Sets the workspace's settings, refusing a document that names anything but a setting or a value it cannot be. */
export async function setConfigOverride(
  host: SessionHost,
  input: { readonly text: string; readonly by: string },
): Promise<{ ok: true; keys: readonly string[] } | { ok: false; error: string }> {
  host.refuseErased();
  let parsed: ReturnType<typeof parseSettings>;
  try {
    parsed = parseSettings(input.text);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  await host.storage.put(SETTINGS, {
    text: input.text,
    by: input.by,
    at: Date.now(),
  } satisfies SettingsDocument);
  // Obeyed now: a mute or a ceiling reaches the work in the same breath.
  host.agent?.spend.configure(parsed.settings);
  await host.machineLine(settingsSetLine(input.by, parsed.keys));
  await host.broadcastSessionSnapshot();
  return { ok: true, keys: parsed.keys };
}

/** Clears the settings: no ceiling and no mute, as a workspace without any starts. */
export async function clearConfigOverride(
  host: SessionHost,
  by: string,
): Promise<{ readonly ok: true }> {
  host.refuseErased();
  const stored = await storedSettings(host.storage);
  await host.storage.delete(SETTINGS);
  host.agent?.spend.configure(readSettings(undefined).settings);
  if (stored !== undefined) {
    await host.machineLine(settingsClearedLine(by));
    await host.broadcastSessionSnapshot();
  }
  return { ok: true };
}
