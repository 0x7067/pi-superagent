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
import { json, send, sessionOf, sockets, type Feature } from "../core.ts";

const configSummary = (stored: SettingsDocument) => ({
  keys: settingsKeysOf(stored.text),
  by: stored.by,
  at: stored.at,
});

function workspaceSettings(scope: string, configOverride?: SettingsDocument, spendPool?: number) {
  const spendUsage = () => ({
    usedUsd: 12.4,
    ...(spendPool === undefined ? {} : { poolUsd: spendPool }),
    resetAt: 1_700_438_400_000,
  });

  function publishConfig(): void {
    for (const socket of sockets)
      if (socket.data.workspace === scope)
        send(socket, { type: "session.snapshot", session: sessionOf(socket) });
  }

  return {
    snapshot: () => ({
      ...(configOverride === undefined ? {} : { config: configSummary(configOverride) }),
      ...(spendPool === undefined ? {} : { spend: spendUsage() }),
    }),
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
      let parsed: ReturnType<typeof parseSettings>;
      try {
        parsed = parseSettings(text);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      configOverride = { text, by, at: 1_700_000_100_000 };
      publishConfig();
      return { ok: true, keys: parsed.keys };
    },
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
      for (const socket of sockets)
        if (socket.data.workspace === scope) send(socket, { type: "session.spend", spend });
      return { ok: true, spend };
    },
  };
}

const byWorkspace = new Map<string, ReturnType<typeof workspaceSettings>>();

function settingsOf(scope: string) {
  const existing = byWorkspace.get(scope);
  if (existing !== undefined) return existing;
  const settings = workspaceSettings(scope);
  byWorkspace.set(scope, settings);
  return settings;
}

// The tests can hold a settings read while the app opens a different workspace.
const heldReads = new Map<
  string,
  {
    readonly arrived: PromiseWithResolvers<void>;
    readonly resume: PromiseWithResolvers<void>;
  }
>();

export const config: Feature = {
  select(scenario) {
    for (const read of heldReads.values()) read.resume.resolve();
    heldReads.clear();
    byWorkspace.clear();
    if (scenario === "s-config")
      byWorkspace.set(
        "",
        workspaceSettings("", { text: "record: true", by: "kim", at: 1_700_000_000_000 }, 50),
      );
  },
  snapshot: (socket) => settingsOf(socket.data.workspace).snapshot(),
  open: [
    (request, { path }) => {
      const control = /^\/test\/config-read\/(hold|wait|release)\/([^/]+)$/u.exec(path);
      if (request.method !== "POST" || control === null) return undefined;
      const [, action, scope] = control;
      if (action === "hold") {
        heldReads.set(scope, { arrived: Promise.withResolvers(), resume: Promise.withResolvers() });
        return json({ ok: true });
      }
      const held = heldReads.get(scope);
      if (held === undefined) return json({ ok: false }, 404);
      if (action === "wait") return held.arrived.promise.then(() => json({ ok: true }));
      heldReads.delete(scope);
      held.resume.resolve();
      return json({ ok: true });
    },
  ],
  api: [
    (request, { path, workspace }) => {
      if (path !== "/api/config") return undefined;
      const answer = () =>
        configRoute(request, settingsOf(workspace ?? ""), "kim", workspace === undefined, json);
      const held = request.method === "GET" ? heldReads.get(workspace ?? "") : undefined;
      if (held === undefined) return answer();
      held.arrived.resolve();
      return held.resume.promise.then(answer);
    },
    (request, { path, workspace }) =>
      path === "/api/spend"
        ? spendRoute(request.method, () => request.text(), settingsOf(workspace ?? ""), "kim", json)
        : undefined,
  ],
};
