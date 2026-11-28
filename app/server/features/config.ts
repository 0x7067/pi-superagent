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

// A test can hold the HTTP reply even after the workspace has applied the operation.
const heldReplies = new Map<
  string,
  {
    readonly arrived: PromiseWithResolvers<void>;
    readonly resume: PromiseWithResolvers<void>;
  }
>();

const replyKey = (scope: string, resource: string, method: string): string =>
  `${scope}/${resource}/${method}`;

async function settingsReply(
  scope: string,
  resource: "config" | "spend",
  method: string,
  answer: Promise<Response>,
): Promise<Response> {
  const held = heldReplies.get(replyKey(scope, resource, method));
  const response = await answer;
  if (held !== undefined) {
    held.arrived.resolve();
    await held.resume.promise;
  }
  return response;
}

export const config: Feature = {
  select(scenario) {
    for (const reply of heldReplies.values()) reply.resume.resolve();
    heldReplies.clear();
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
      const control =
        /^\/test\/settings-reply\/(hold|wait|release)\/([^/]+)\/(config|spend)\/(GET|PUT|DELETE)$/u.exec(
          path,
        );
      if (request.method !== "POST" || control === null) return undefined;
      const [, action, scope, resource, method] = control;
      const key = replyKey(scope, resource, method);
      if (action === "hold") {
        if (heldReplies.has(key)) return json({ ok: false }, 409);
        heldReplies.set(key, { arrived: Promise.withResolvers(), resume: Promise.withResolvers() });
        return json({ ok: true });
      }
      const held = heldReplies.get(key);
      if (held === undefined) return json({ ok: false }, 404);
      if (action === "wait") return held.arrived.promise.then(() => json({ ok: true }));
      heldReplies.delete(key);
      held.resume.resolve();
      return json({ ok: true });
    },
  ],
  api: [
    (request, { path, workspace }) => {
      if (path !== "/api/config") return undefined;
      const scope = workspace ?? "";
      const answer = configRoute(request, settingsOf(scope), "kim", workspace === undefined, json);
      return settingsReply(scope, "config", request.method, answer);
    },
    (request, { path, workspace }) => {
      if (path !== "/api/spend") return undefined;
      const scope = workspace ?? "";
      const answer = spendRoute(
        request.method,
        () => request.text(),
        settingsOf(scope),
        "kim",
        json,
      );
      return settingsReply(scope, "spend", request.method, answer);
    },
  ],
};
