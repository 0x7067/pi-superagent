// The workspace's settings document and weekly pool of model spend. The s-config scenario opens with both in force.
import { configRoute } from "../../../src/config-route.ts";
import {
  parseSettings,
  SETTINGS_KEYS,
  type SettingsDocument,
  settingsKeysOf,
  weeklyPoolProblem,
} from "../../../src/settings.ts";
import { spendRoute } from "../../../src/spend-route.ts";
import { json, mode, send, sockets, type Feature } from "../core.ts";
import { conversationsOf } from "./conversations.ts";

let configOverride: SettingsDocument | undefined;
let spendPool: number | undefined;
const spendUsage = () => ({
  usedUsd: 12.4,
  ...(spendPool === undefined ? {} : { poolUsd: spendPool }),
  resetAt: 1_700_438_400_000,
});

const configSummary = (stored: SettingsDocument) => ({
  keys: settingsKeysOf(stored.text),
  by: stored.by,
  at: stored.at,
});

function publishConfig(): void {
  for (const socket of sockets)
    send(socket, {
      type: "session.snapshot",
      session: {
        conversations: conversationsOf(socket.data.id),
        ...(configOverride === undefined ? {} : { config: configSummary(configOverride) }),
      },
    });
}

const settings = {
  async configView() {
    return {
      file: { keys: SETTINGS_KEYS },
      ...(configOverride === undefined
        ? {}
        : { override: { ...configOverride, ...configSummary(configOverride) } }),
    };
  },
  async clearConfigOverride() {
    configOverride = undefined;
    publishConfig();
    return { ok: true };
  },
  async setConfigOverride({ text, by }: { readonly text: string; readonly by: string }) {
    try {
      const { keys } = parseSettings(text);
      configOverride = { text, by, at: 1_700_000_100_000 };
      publishConfig();
      return { ok: true, keys };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
};

const spend = {
  async spendView() {
    return spendUsage();
  },
  async setSpendPool({ usd }: { readonly usd: number | undefined }) {
    if (usd !== undefined) {
      const error = weeklyPoolProblem(usd);
      if (error !== undefined) return { ok: false, error };
    }
    spendPool = usd;
    const spend = spendUsage();
    for (const socket of sockets) send(socket, { type: "session.spend", spend });
    return { ok: true, spend };
  },
};

export const config: Feature = {
  select() {
    spendPool = mode.scenario === "s-config" ? 50 : undefined;
    configOverride =
      mode.scenario === "s-config"
        ? { text: "record: true", by: "kim", at: 1_700_000_000_000 }
        : undefined;
  },
  snapshot: () => ({
    ...(configOverride === undefined ? {} : { config: configSummary(configOverride) }),
    ...(spendPool === undefined ? {} : { spend: spendUsage() }),
  }),
  api: [
    (request, { path, workspace }) =>
      path === "/api/config"
        ? configRoute(request, settings, "kim", workspace === undefined, json)
        : undefined,
    (request, { path }) =>
      path === "/api/spend"
        ? spendRoute(request.method, () => request.text(), spend, "kim", json)
        : undefined,
  ],
};
