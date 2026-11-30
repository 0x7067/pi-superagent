import { encodeBase64 } from "../shared/base64.ts";
// The workspace's browser screen: its stills, the live screen and Teach.
import type { Result, Sources } from "../app.contract.d.ts";
import { ROOT_CONVERSATION_ID } from "../shared/protocol.ts";
import { MAX_DEMONSTRATION_DESCRIPTION, MAX_DEMONSTRATION_MS } from "../shared/teaching-policy.ts";
import { authorized, origin, scopeApi } from "./http.ts";
import { textOf } from "../shared/record.ts";

/**
 * A still of the bot's screen for its details panel, as a picture the app shows inline: read with the person's own
 * sign-in, so a device token reaches it as a cookie does. The Worker answers 204 while the screen shows nothing, and
 * the read never starts the browser (src/browser.ts).
 */
const readStill = async (
  token: string,
  scope: string,
  chat: number,
): Promise<Result<"readStill">> => {
  const empty = { scope, conversation: chat, src: "" };
  try {
    const response = await fetch(`${computerBase(scope)}still?chat=${chat}`, {
      headers: authorized(token),
      redirect: "error",
    });
    if (response.status === 204 || !response.ok) return empty;
    const type = response.headers.get("Content-Type") ?? "image/jpeg";
    return {
      ...empty,
      src: `data:${type};base64,${encodeBase64(new Uint8Array(await response.arrayBuffer()))}`,
    };
  } catch {
    return empty;
  }
};

/** A POST to the workspace's browser, with the person's sign-in: its JSON answer, or why it failed. */
const browserPost = async (
  token: string,
  scope: string,
  path: string,
  body: unknown,
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly body: Record<string, unknown>;
}> => {
  const response = await fetch(`${computerBase(scope)}${path}`, {
    method: "POST",
    headers: { ...authorized(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
  });
  const answer: unknown = await response.json().catch(() => undefined);
  return {
    ok: response.ok,
    status: response.status,
    body: typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {},
  };
};

const recordedElapsed = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;

/**
 * The live screen as it opens on a bot: its screen put in front, so the person never acts on another bot's page, and
 * a demonstration under way read back, so Teach a task picks up where it is.
 */
const openScreen = async (
  token: string,
  scope: string,
  chat: number,
  request: number,
): Promise<Result<"openScreen">> => {
  const failed = (error: string): Result<"openScreen"> => ({
    request,
    ok: false,
    error,
    recordingAt: 0,
    recordingBot: 0,
    recordingFinished: false,
    recordingOwned: false,
    elapsedMs: 0,
  });
  try {
    const shown = await browserPost(token, scope, "show", { chat });
    if (!shown.ok) return failed(textOf(shown.body.error) || "The screen did not open.");
    const status = await fetch(`${computerBase(scope)}status`, {
      headers: authorized(token),
      redirect: "error",
    });
    type Recording = { startedAt?: unknown; bot?: unknown };
    const browser = (await status.json().catch(() => undefined)) as
      | { recording?: Recording; unsaved?: Recording; elapsedMs?: unknown }
      | undefined;
    const recording = browser?.recording ?? browser?.unsaved;
    const startedAt = typeof recording?.startedAt === "number" ? recording.startedAt : 0;
    const bot = typeof recording?.bot === "number" ? recording.bot : ROOT_CONVERSATION_ID;
    const elapsedMs = recordedElapsed(browser?.elapsedMs);
    return {
      request,
      ok: true,
      error: "",
      recordingAt: startedAt,
      recordingBot: startedAt === 0 ? 0 : bot,
      recordingFinished:
        (browser?.recording == null && browser?.unsaved != null) ||
        elapsedMs >= MAX_DEMONSTRATION_MS,
      recordingOwned: typeof recording?.bot === "number",
      elapsedMs,
    };
  } catch {
    return failed("Could not reach the computer.");
  }
};

/**
 * Teach a task on a bot's screen (src/teach.ts): `start` records, `stop` hands the recording to the bot with what the
 * person said it shows, and `cancel` drops it unhanded.
 */
const teachTask = async (
  token: string,
  scope: string,
  chat: number,
  what: string,
  description: string,
  startedAt: number,
): Promise<Result<"teach">> => {
  const answer = (fields: Partial<Result<"teach">>): Result<"teach"> => ({
    scope,
    bot: chat,
    operation: what,
    recordingAt: startedAt,
    description,
    ok: true,
    error: "",
    startedAt: 0,
    steps: 0,
    recordingMissing: false,
    elapsedMs: 0,
    ...fields,
  });
  const path =
    what === "start"
      ? "record"
      : what === "stop"
        ? "record/stop"
        : what === "cancel"
          ? "record/cancel"
          : "";
  if (path === "") return answer({ ok: false, error: "Start, stop or cancel a recording." });
  try {
    const sent = await browserPost(
      token,
      scope,
      path,
      what === "start" ? { chat } : { chat, description, startedAt },
    );
    if (!sent.ok)
      return answer({
        ok: false,
        recordingMissing: sent.status === 404,
        error: textOf(sent.body.error) || "That did not work. Try again.",
      });
    return answer({
      startedAt: typeof sent.body.startedAt === "number" ? sent.body.startedAt : 0,
      steps: typeof sent.body.steps === "number" ? sent.body.steps : 0,
      elapsedMs: recordedElapsed(sent.body.elapsedMs),
    });
  } catch {
    return answer({ ok: false, error: "Could not reach the computer." });
  }
};

/**
 * The workspace's live browser screen, where a person takes over: the Worker serves it under the scope's API, behind
 * the same sign-in as the app (src/browser-route.ts `browserRoute`), at the address `browser_take_over` gives the bot. It
 * opens on the screen of the chat open in the app, as each bot browses in a window of its own.
 */
export const computerUrl = (scope: string, chat: number): string =>
  `${computerBase(scope)}?chat=${chat}`;

/** The workspace's browser on the Worker: its take-over page, and beside it the screen, its stills and Teach a task. */
export const computerBase = (scope: string): string => `${origin}${scopeApi(scope)}/computer/`;

export const computerSources = {
  readTeachingPolicy: () => ({
    durationMs: MAX_DEMONSTRATION_MS,
    descriptionCharacters: MAX_DEMONSTRATION_DESCRIPTION,
  }),
  readStill: ([token, scope, chat]) => readStill(token, scope, chat),
  openScreen: ([token, scope, chat, request]) => openScreen(token, scope, chat, request),
  teach: ([token, scope, chat, what, description, startedAt]) =>
    teachTask(token, scope, chat, what, description, startedAt),
} satisfies Partial<Sources>;
