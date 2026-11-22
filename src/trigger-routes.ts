import { isWorkspaceId, repoSessionName, workspaceSessionName } from "./workspaces.ts";
import { workspaceDirectory } from "./session-index.ts";
import type { Session } from "./session.ts";
import { BACKLOG_RETRY_SECONDS, MAX_TRIGGER_PAYLOAD_BYTES } from "./triggers.ts";
import { SLACK_EVENTS_HOOK, type SlackEventOutcome, type SlackRequest } from "./slack.ts";

/**
 * The HTTP side of event triggers: the public route a sender calls, and the signed-in route a person manages a
 * workspace's triggers through. The Session holds the triggers; these only find the workspace and shape the answer.
 */

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

/**
 * The public path a trigger's calls take: `/api/hooks/<id>`, with `?workspace=<uuid>` for a workspace a person
 * created.
 */
export const hookRoute = /^\/api\/hooks\/([^/]+)\/?$/u;

/** The public path Slack's Events API calls (src/slack.ts), with the same workspace selector as a trigger's. */
export const slackHookRoute = new RegExp(`^/api/hooks/${SLACK_EVENTS_HOOK}/?$`, "u");

/**
 * The headers a sender names its delivery with, which its own retry repeats, in the order they are read. The generic
 * `Idempotency-Key` first, then each service's: GitHub's `X-GitHub-Delivery`, Linear's `Linear-Delivery` ("A UUID (v4)
 * that uniquely identifies this payload", https://linear.app/developers/webhooks#webhook-payload), PagerDuty's
 * `X-Webhook-Id` ("repeated for each delivery attempt", https://docs.pagerduty.com/developer/webhook-behavior) and
 * Sentry's `Request-ID` (https://docs.sentry.io/integrations/integration-platform/webhooks/#headers). Without one, the
 * body's hash stands in.
 */
export const DELIVERY_ID_HEADERS = [
  "Idempotency-Key",
  "X-GitHub-Delivery",
  "Linear-Delivery",
  "X-Webhook-Id",
  "Request-ID",
] as const;

/** The bearer key a call presents: the `Authorization` header, else a `key` query parameter for a sender that sets no header. */
const presentedKey = (request: Request, url: URL): string => {
  const header = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer\s+(\S+)\s*$/iu.exec(header);
  return bearer?.[1] ?? url.searchParams.get("key") ?? "";
};

/** Reads at most `limit` bytes of a body; undefined when it holds more, so a large body is refused, never cut. */
async function boundedText(request: Request, limit: number): Promise<string | undefined> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export type HookEnv = Pick<Env, "SESSIONS" | "SESSION_INDEX" | "GITHUB_REPO">;

/**
 * The workspace a trigger call names: a workspace a person created (`?workspace=`), or the served repository's.
 */
async function workspace(env: HookEnv, url: URL) {
  const created = url.searchParams.get("workspace");
  return workspaceSession(
    env,
    created !== null ? { kind: "workspace", id: created } : { kind: "repo" },
  );
}

/** The Session of the workspace a selector names, once it exists; undefined for one nobody made. */
export async function workspaceSession(
  env: HookEnv,
  selector: { readonly kind: "repo" } | { readonly kind: "workspace"; readonly id: string },
) {
  const created = selector.kind === "workspace" ? selector.id : null;
  if (created !== null) {
    // A workspace exists once the directory holds it; an id nobody created opens no session.
    if (!isWorkspaceId(created) || !(await workspaceDirectory(env).hasWorkspace(created)))
      return undefined;
    return env.SESSIONS.getByName(workspaceSessionName(created));
  }
  return env.GITHUB_REPO === ""
    ? undefined
    : env.SESSIONS.getByName(repoSessionName(env.GITHUB_REPO));
}

/**
 * A sender's call to a trigger. 200 means the event was admitted to the bot's conversation (the run is not awaited);
 * `{"result": "ignored"}` with 200 an event the trigger's match turned away; 401 a missing or wrong key; 404 no such
 * trigger; 410 a trigger whose until has passed; 413 a body over the bound; 429 with `Retry-After` while the bot holds
 * as many events as it may until its workflows have run, and 503 with `Retry-After` while the workspace may not spend
 * (nothing admitted in either). A failure before admission answers 500,
 * so the sender retries, and the request id makes the retry land once.
 */
export async function triggerCall(
  request: Request,
  env: HookEnv,
  triggerId: string,
): Promise<Response> {
  if (request.method !== "POST")
    return reply({ error: "Method not allowed" }, 405, { Allow: "POST" });
  const url = new URL(request.url);
  const session = await workspace(env, url);
  if (session === undefined) return reply({ error: "No such trigger" }, 404);
  const key = presentedKey(request, url);
  if (key === "") return reply({ error: "A bearer key is required" }, 401);
  const body = await boundedText(request, MAX_TRIGGER_PAYLOAD_BYTES);
  if (body === undefined)
    return reply({ error: `The body is over ${MAX_TRIGGER_PAYLOAD_BYTES} bytes` }, 413);
  const deliveryId = DELIVERY_ID_HEADERS.map((name) => request.headers.get(name)).find(
    (value): value is string => value !== null && value.trim() !== "",
  );
  const contentType = request.headers.get("Content-Type") ?? undefined;
  try {
    const outcome = await session.hook({
      triggerId,
      key,
      event: {
        source: "webhook",
        body,
        ...(deliveryId === undefined ? {} : { deliveryId }),
        ...(contentType === undefined ? {} : { contentType }),
      },
    });
    if (outcome.kind === "unknown") return reply({ error: "No such trigger" }, 404);
    if (outcome.kind === "unauthorized") return reply({ error: "Invalid key" }, 401);
    // An expired trigger is gone for good, so the sender may stop calling; an event its match turns away was received
    // and needs no retry.
    if (outcome.kind === "ignored")
      return outcome.reason === "expired"
        ? reply({ error: "The trigger has expired" }, 410)
        : reply({ result: "ignored" }, 200);
    if (outcome.kind === "paused") {
      // Nothing was admitted: the sender retries once the pause ends, and the request id keeps that retry to one event.
      const seconds = Math.max(1, Math.ceil((outcome.until - Date.now()) / 1000));
      return reply(
        {
          error: "The workspace is not spending now",
          until: new Date(outcome.until).toISOString(),
        },
        503,
        { "Retry-After": String(seconds) },
      );
    }
    if (outcome.kind === "busy")
      // Nothing was admitted: the bot's workflows have yet to run over what it holds, and a retry finds room after.
      return reply(
        { error: "The trigger's bot holds as many events as it can until its workflows have run" },
        429,
        { "Retry-After": String(BACKLOG_RETRY_SECONDS) },
      );
    return reply({ result: outcome.duplicate ? "duplicate" : "accepted" }, 200);
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Trigger call failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return reply({ error: "event not taken" }, 500);
  }
}

/** What the Slack route reaches of a workspace's Session. */
type SlackSession = { slackEvent(request: SlackRequest): Promise<SlackEventOutcome> };

/**
 * Slack's Events API calling the workspace (https://docs.slack.dev/apis/events-api/). The Session verifies the
 * signature with the Slack app's signing secret before it reads the body. 200 answers a `url_verification` with its
 * challenge, and every event the workspace took or chose to ignore, so Slack does not retry it; 401 a missing, wrong or
 * stale signature; 404 a workspace without Slack set up; 413 a body over the bound. A failure before the event was
 * admitted answers 500, so Slack retries, and the event's id makes the retry land once. Nothing waits for the bot's
 * run: Slack hears back well within its three seconds.
 */
export async function slackCall(
  request: Request,
  env: HookEnv,
  find: (env: HookEnv, url: URL) => Promise<SlackSession | undefined> = workspace,
): Promise<Response> {
  if (request.method !== "POST")
    return reply({ error: "Method not allowed" }, 405, { Allow: "POST" });
  const session = await find(env, new URL(request.url));
  if (session === undefined) return reply({ error: "No such workspace" }, 404);
  const body = await boundedText(request, MAX_TRIGGER_PAYLOAD_BYTES);
  if (body === undefined)
    return reply({ error: `The body is over ${MAX_TRIGGER_PAYLOAD_BYTES} bytes` }, 413);
  try {
    const outcome = await session.slackEvent({
      body,
      timestamp: request.headers.get("X-Slack-Request-Timestamp"),
      signature: request.headers.get("X-Slack-Signature"),
    });
    switch (outcome.kind) {
      case "unconfigured":
        return reply({ error: "Slack is not set up for this workspace" }, 404);
      case "unauthorized":
        return reply(
          { error: outcome.reason === "stale" ? "The request is too old" : "Invalid signature" },
          401,
        );
      case "challenge":
        return reply({ challenge: outcome.challenge }, 200);
      case "ignored":
        return reply({ result: "ignored" }, 200);
      case "accepted":
        return reply({ result: outcome.duplicate ? "duplicate" : "accepted" }, 200);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Slack event failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return reply({ error: "event not taken" }, 500);
  }
}

/** What the person route reaches of a workspace's Session. */
type TriggerSession = Pick<
  DurableObjectStub<Session>,
  "triggers" | "createTrigger" | "deleteTrigger"
>;

/**
 * A signed-in person managing a workspace's triggers: `GET` lists them, `POST {instruction, conversationId?, until?,
 * match?, batchMinutes?, workflow?}` makes one and answers its key once, and `DELETE <id>` removes one. `id` is the
 * path segment after `triggers/`, if any.
 */
export async function triggerApi(
  request: Request,
  session: TriggerSession,
  by: string,
  id: string | undefined,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  if (id === undefined) {
    if (request.method === "GET") return reply(await session.triggers(origin), 200);
    if (request.method !== "POST")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
    const input: unknown = await request.json().catch(() => null);
    if (typeof input !== "object" || input === null) return reply({ error: "invalid JSON" }, 400);
    const { instruction, conversationId, until, match, batchMinutes, workflow } = input as Record<
      string,
      unknown
    >;
    if (typeof instruction !== "string")
      return reply({ error: "A trigger needs an instruction" }, 400);
    if (
      conversationId !== undefined &&
      (typeof conversationId !== "number" || !Number.isSafeInteger(conversationId))
    )
      return reply({ error: "conversationId must name a conversation" }, 400);
    // The Session checks the attributes, as it does for the bot's own tools.
    const made = await session.createTrigger({
      origin,
      instruction,
      by,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(until === undefined ? {} : { until }),
      ...(match === undefined ? {} : { match }),
      ...(batchMinutes === undefined ? {} : { batchMinutes }),
      ...(workflow === undefined ? {} : { workflow }),
    });
    return made.ok ? reply(made.made, 200) : reply({ error: made.error }, 400);
  }
  if (request.method !== "DELETE")
    return reply({ error: "Method not allowed" }, 405, { Allow: "DELETE" });
  const { deleted } = await session.deleteTrigger(id);
  return deleted ? reply({ deleted }, 200) : reply({ error: "No such trigger" }, 404);
}
