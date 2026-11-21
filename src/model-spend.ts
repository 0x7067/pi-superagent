import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type { WorkspaceSettings } from "./settings.ts";

/** How long work waits after a provider refuses to spend: short, and it expires on its own. */
export const REFUSAL_PAUSE_MS = 15 * 60_000;

/** How long a muted session waits before it asks again, since a person can lift a mute at any moment. */
export const MUTE_CHECK_MS = 5 * 60_000;

/** How much of a provider's own message the one sentence keeps. */
const MESSAGE_MAX_CHARS = 300;

/**
 * A provider refusing to work: its account is out of balance, its plan's quota is spent, a key hit its cap, or it is
 * throttling the caller. All of them are the provider's condition, not a fault of the request, and the work only has
 * to wait for them out.
 */
export type ProviderRefusal = {
  /** Which provider refused. */
  readonly provider: string;
  /** The provider's own message. */
  readonly message: string;
  /** The link the message carries, when it carries one, so a person can act on it. */
  readonly url?: string;
};

/**
 * The words a provider really sends when it will not spend: a cap, a quota, a balance, a budget, or a throttle. The
 * caps and balances are pi-ai's own list of what is never retried; the rest is what its classifier leaves to a retry.
 * They are deliberately specific: a bare `limit` matches a context length a model may refuse for reasons that are the
 * work's own, and a bare `429` matches a byte count.
 */
const REFUSAL_WORDS = new RegExp(
  [
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
    '"code"\\s*:\\s*"?1308(?![0-9])',
    "insufficient[_ ]?quota",
    "exceeded your current quota",
    "quota",
    "out of budget",
    "budget exceeded",
    "spend(ing)? limit",
    "usage limit",
    "(daily|weekly|monthly|annual) (limit|cap|budget)",
    "(limit|cap) (reached|exceeded)",
    "billing",
    "payment required",
    "insufficient (funds|balance|credits?)",
    "(out of|no|zero|empty|exhausted)[ _-]?(credits?|balance|funds|budget)",
    "available balance",
    "resource[_ ]?exhausted",
    "rate.?limit",
    "too many requests",
    "requests per (minute|hour|day)",
    "slow down",
    // A status code, never part of a longer word or number, as pi-ai's classifier reads one.
    "(?<![a-z0-9])429(?![a-z0-9])",
  ].join("|"),
  "i",
);

/**
 * What a model error reads as when it is the work's or the session's to answer rather than the provider's: a context
 * that does not fit, a request the model rejected, or nothing to answer. A refusal's own words may name a limit, so
 * these are read first.
 */
const NOT_A_REFUSAL = new RegExp(
  [
    "context (length|window)",
    "maximum context",
    "too many tokens",
    "(prompt|input|request) is too long",
    "nothing to answer",
    "no model is configured",
  ].join("|"),
  "i",
);

const URL_PATTERN = /(https?:\/\/[^\s)"'<>\\]+)/;

const clip = (text: string): string =>
  text.length <= MESSAGE_MAX_CHARS ? text : `${text.slice(0, MESSAGE_MAX_CHARS)}…`;

/**
 * The one check of the class of failure: a terminal assistant message that is a provider refusing to spend, or
 * `undefined` when it is anything else — a real model error, a tool failure, an aborted turn, a plain answer. Every
 * model call of the session passes `SpendWatch.models()`, which calls this; nothing else decides what a refusal is.
 */
export function providerRefusalOf(message: {
  readonly provider?: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}): ProviderRefusal | undefined {
  if (message.stopReason !== "error" || message.errorMessage === undefined) return undefined;
  const text = message.errorMessage;
  if (NOT_A_REFUSAL.test(text) || !REFUSAL_WORDS.test(text)) return undefined;
  const url = URL_PATTERN.exec(text)?.[1];
  return {
    provider: message.provider ?? "the model provider",
    message: clip(text),
    ...(url === undefined ? {} : { url }),
  };
}

/**
 * The one sentence a person reads when the session stops spending: which provider refused, what it said, the link it
 * carries, and what they can do. It says what is true — the session's own work waits, and a message they send is
 * still answered — rather than claiming a stop nothing can make.
 */
export function refusalSentence(refusal: ProviderRefusal, wait: number): string {
  const minutes = Math.max(1, Math.round(wait / 60_000));
  return (
    `${refusal.provider} refused model calls: "${refusal.message}"${refusal.url === undefined ? "" : ` (${refusal.url})`}. ` +
    `Work that needs a model is waiting and starts again on its own in about ${minutes} minutes; a message you send here is still answered.`
  );
}

/** The same sentence for the session's own ceiling, which no provider's cap covers. */
export function ceilingSentence(ceiling: number, spent: number): string {
  return (
    `Model spend for the day reached this session's ceiling (` +
    `$${round(spent)} of $${round(ceiling)}, maxDailySpend): ` +
    "work that needs a model is waiting until the day turns over in UTC or until the ceiling is raised; a message you send here is still answered."
  );
}

/** The same sentence for the workspace's weekly pool, which spans the days the daily ceiling counts one by one. */
export function weeklySentence(pool: number, spent: number, resetAt: number): string {
  return (
    `Model spend for the week used up this workspace's weekly pool ($${round(spent)} of $${round(pool)}): ` +
    `work that needs a model is waiting until the pool resets on ${new Date(resetAt).toISOString().slice(0, 10)} at 00:00 UTC ` +
    "or until the pool is raised; a message you send here is still answered."
  );
}

const round = (usd: number): number => Math.round(usd * 100) / 100;

/**
 * What the session spent today, and the condition a person was already told about. The session keeps it, so a
 * restarted session neither forgets the day's spend nor says the same thing twice.
 */
export type SpendState = {
  /** The UTC day the spend belongs to, `YYYY-MM-DD`. */
  day: string;
  /** What the session's model calls cost today, in US dollars. */
  usd: number;
  /** The UTC week the weekly spend belongs to: its Monday, `YYYY-MM-DD`. Absent in a record an older version kept. */
  week?: string;
  /** What the session's model calls cost this week, in US dollars. */
  weekUsd?: number;
  /**
   * The condition a person was told about, as `${provider}:${message}`, `ceiling:${day}` or `weekly:${week}`.
   */
  reported?: string;
};

/** The week's spend against the workspace's pool, as the app shows it. */
export type SpendUsage = {
  /** What the week has spent, in US dollars. */
  readonly usedUsd: number;
  /** The workspace's weekly pool, in US dollars; absent while none is set. */
  readonly poolUsd?: number;
  /** When the week, and so the pool, resets: the next Monday at 00:00 UTC, in Unix milliseconds. */
  readonly resetAt: number;
};

/** The session's side of the watch: what it stored, where it writes, and where one line goes. */
export type SpendPort = {
  /** The record as the session stored it, read as the session opened. */
  readonly state?: SpendState;
  readonly save: (state: SpendState) => void;
  /** Says one line in the session's conversation, where a person reads it. */
  readonly say: (line: string) => void;
};

/** Until when the session may not spend: what a caller sleeps for, or waits for the next decision. */
export type SpendPause = { readonly until: number };

/**
 * The session's model spend, watched in the one place every model call passes. It reads each terminal response for
 * the two things that stop the session spending — a provider refusing to work, and the session's own ceiling for the
 * day — and it answers the one question the code that starts a model turn asks: may the session spend now?
 *
 * It does not block a call: a turn already in flight finishes, and every turn the session starts itself waits. The
 * one line a person reads is a plain entry in the session's conversation, so reporting costs nothing.
 */
export type SpendWatch = {
  /** The session's model access with the watch on it: what `HarnessOptions.models` is given. */
  readonly models: (base: Models) => Models;
  /**
   * Why the session may not spend at all now, and until when: a provider refused, the day reached the ceiling, or a
   * person muted it. Everything the session starts itself waits, its reports to a person among them, since not even
   * those can be answered.
   */
  readonly spend: () => SpendPause | undefined;
  /**
   * Why a *work* turn may not start now, and when to look again: the same conditions, except that a person's mute stops
   * the work and leaves them what the session tells them. A mute is the record-only switch: it has always meant "act on
   * nothing", and this only says that a worker's turn is acting. The time is never more than `MUTE_CHECK_MS` away, so
   * work that sleeps on it goes on soon after a person lifts the limit.
   */
  readonly work: () => SpendPause | undefined;
  /**
   * What the workspace's settings say about spending: whether they mute the session (`record`), and the day's ceiling
   * (`maxDailySpend`). Given again whenever they are read or changed.
   */
  readonly configure: (config: WorkspaceSettings | undefined) => void;
  /**
   * The workspace's weekly pool, in US dollars, or `undefined` for none: set when the session opens and whenever a
   * person changes it. A pool raised above the week's spend, or taken away, lifts the pause it made.
   */
  readonly pool: (usd: number | undefined) => void;
  /** The week's spend, the pool and when it resets. */
  readonly usage: () => SpendUsage;
};

/**
 * What the code that starts a model turn reads before it starts one: whether the session may spend now, and until
 * when. A caller that only has to wait holds this, not the watch that decides it.
 */
export type SpendGate = Pick<SpendWatch, "spend" | "work">;

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

const nextUtcMidnight = (at: number): number => {
  const date = new Date(at);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
};

/** The Monday, at 00:00 UTC, of the week `at` falls in: weeks run Monday to Sunday in UTC, as ISO weeks do. */
const weekStart = (at: number): number => {
  const date = new Date(at);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday);
};

const utcWeek = (at: number): string => utcDay(weekStart(at));

const nextUtcMonday = (at: number): number => weekStart(at) + 7 * 24 * 60 * 60_000;

/** A pause the watch holds, and what it is known by. */
type Pause = { until: number; key: string; provider?: string };

/**
 * `now` is the clock the watch reads, defaulting to the wall clock: a session hands in the Harness's own clock, so
 * the pause a test moves runs out when the test says it does.
 */
export function createSpendWatch(port?: SpendPort, now: () => number = Date.now): SpendWatch {
  let pause: Pause | undefined;
  let muted = false;
  let ceiling: number | undefined;
  let weekly: number | undefined;
  const opened = now();
  const stored = port?.state ?? { day: utcDay(opened), usd: 0 };
  // A record an older version kept has no week: the day it counted is the week's spend so far, when it is this week's.
  let state: SpendState =
    stored.week !== undefined
      ? stored
      : {
          ...stored,
          week: utcWeek(opened),
          weekUsd:
            utcWeek(Date.parse(`${stored.day}T00:00:00Z`)) === utcWeek(opened) ? stored.usd : 0,
        };
  let wrapped: Models | undefined;

  const store = (): void => {
    port?.save({ ...state });
  };

  /**
   * Rolls the day and the week over: each starts from nothing, and a ceiling or a pool pause belongs to the day or the
   * week it was made in.
   */
  const roll = (at: number): void => {
    const day = utcDay(at);
    const week = utcWeek(at);
    if (state.day === day && state.week === week) return;
    if (state.day !== day) {
      state = { ...state, day, usd: 0 };
      if (pause?.key.startsWith("ceiling:")) pause = undefined;
    }
    if (state.week !== week) {
      state = { ...state, week, weekUsd: 0 };
      if (pause?.key.startsWith("weekly:")) pause = undefined;
    }
    store();
  };

  /** Stops the session spending on the provider's condition, and tells a person once about it. */
  const refuse = (refusal: ProviderRefusal, at: number): void => {
    const until = at + REFUSAL_PAUSE_MS;
    pause = {
      until,
      key: `${refusal.provider}:${refusal.message}`,
      provider: refusal.provider,
    };
    if (state.reported === pause.key) return;
    state.reported = pause.key;
    store();
    port?.say(refusalSentence(refusal, until - at));
  };

  /**
   * Stops the session spending because the week used up the pool or the day reached the ceiling, and tells a person
   * once about it. The pool is read first: its pause lasts until the week resets, which outlasts the day's.
   */
  const reachCeiling = (at: number): void => {
    const weekUsd = state.weekUsd ?? 0;
    if (weekly !== undefined && weekUsd >= weekly) {
      const resetAt = nextUtcMonday(at);
      pause = { until: resetAt, key: `weekly:${state.week}` };
      if (state.reported === pause.key) return;
      state.reported = pause.key;
      store();
      port?.say(weeklySentence(weekly, weekUsd, resetAt));
      return;
    }
    if (ceiling === undefined || state.usd < ceiling) return;
    pause = { until: nextUtcMidnight(at), key: `ceiling:${state.day}` };
    if (state.reported === pause.key) return;
    state.reported = pause.key;
    store();
    port?.say(ceilingSentence(ceiling, state.usd));
  };

  /** Lifts a pause a limit made that the limit no longer holds: a ceiling or a pool raised, or taken away. */
  const lift = (): void => {
    if (pause?.key.startsWith("ceiling:") && (ceiling === undefined || state.usd < ceiling)) {
      pause = undefined;
    }
    if (
      pause?.key.startsWith("weekly:") &&
      (weekly === undefined || (state.weekUsd ?? 0) < weekly)
    ) {
      pause = undefined;
    }
  };

  /** Reads one terminal response: what it cost, and whether the provider refused it. */
  const note = (message: AssistantMessage, model: Model<Api>): void => {
    const at = now();
    roll(at);
    const cost = message.usage?.cost?.total;
    if (typeof cost === "number" && cost > 0) {
      state = { ...state, usd: state.usd + cost, weekUsd: (state.weekUsd ?? 0) + cost };
      store();
    }
    const refusal = providerRefusalOf(message);
    if (refusal !== undefined) {
      refuse(refusal, at);
      return;
    }
    // The provider that refused answers again: its condition cleared, and a later refusal of the same kind is news
    // again. A turn the person's own message started counts, since the provider is the provider either way.
    const provider = message.provider ?? model.provider;
    if (
      message.stopReason !== "error" &&
      message.stopReason !== "aborted" &&
      pause?.provider === provider
    ) {
      pause = undefined;
      if (state.reported?.startsWith(`${provider}:`)) {
        const { reported: _reported, ...rest } = state;
        state = rest;
      }
      store();
    }
    reachCeiling(at);
  };

  /**
   * The stream of one response, read when it ends. The caller keeps the stream it was handed: the watch only listens,
   * so it can neither change a response nor delay one.
   */
  const watching = <T extends { result(): Promise<AssistantMessage> }>(
    stream: T,
    model: Model<Api>,
  ): T => {
    void stream.result().then(
      (message) => note(message, model),
      () => undefined,
    );
    return stream;
  };

  /** The completed response of a one-shot call, read as the stream's is. */
  const completed = async (
    answer: Promise<AssistantMessage>,
    model: Model<Api>,
  ): Promise<AssistantMessage> => {
    const message = await answer;
    note(message, model);
    return message;
  };

  return {
    models(base: Models): Models {
      if (wrapped !== undefined) return wrapped;
      const gated: Models = {
        getProviders: () => base.getProviders(),
        getProvider: (id) => base.getProvider(id),
        getModels: (provider) => base.getModels(provider),
        getModel: (provider, id) => base.getModel(provider, id),
        getModelsOfType: (type, provider) => base.getModelsOfType(type, provider),
        getModelOfType: (type, provider, id) => base.getModelOfType(type, provider, id),
        getAllModels: (provider) => base.getAllModels(provider),
        refresh: (options) => base.refresh(options),
        checkAuth: (providerId, options) => base.checkAuth(providerId, options),
        getAvailable: (providerId, options) => base.getAvailable(providerId, options),
        getAvailableOfType: (type, providerId, options) =>
          base.getAvailableOfType(type, providerId, options),
        getAllAvailable: (providerId, options) => base.getAllAvailable(providerId, options),
        getAuth: base.getAuth.bind(base),
        login: (providerId, type, interaction, options) =>
          base.login(providerId, type, interaction, options),
        logout: (providerId, options) => base.logout(providerId, options),
        stream: (model, context, options) => watching(base.stream(model, context, options), model),
        complete: (model, context, options) =>
          completed(base.complete(model, context, options), model),
        streamSimple: (model, context, options) =>
          watching(base.streamSimple(model, context, options), model),
        completeSimple: (model, context, options) =>
          completed(base.completeSimple(model, context, options), model),
        streamDeferred: (model, handle, options) =>
          watching(base.streamDeferred(model, handle, options), model),
        fetchDeferred: (model, handle, options) =>
          completed(base.fetchDeferred(model, handle, options), model),
        cancelDeferred: (model, handle, options) => base.cancelDeferred(model, handle, options),
        generateImages: (model, context, options) => base.generateImages(model, context, options),
        classify: (model, context, options) => base.classify(model, context, options),
      };
      wrapped = gated;
      return gated;
    },
    spend(): SpendPause | undefined {
      const at = now();
      roll(at);
      // The mute is not here: it stops the work, and a person who mutes the session still hears what it has to tell
      // them, which is what observe mode is for.
      if (pause !== undefined && at < pause.until) {
        return { until: pause.until };
      }
      pause = undefined;
      return undefined;
    },
    work(): SpendPause | undefined {
      const at = now();
      roll(at);
      // Work that waits sleeps until the time given here, and nothing wakes it sooner: it looks again within
      // MUTE_CHECK_MS, as under a mute, because a person can raise the pool or the ceiling at any moment, and a pool's
      // pause otherwise lasts until Monday.
      if (pause !== undefined && at < pause.until) {
        return { until: Math.min(pause.until, at + MUTE_CHECK_MS) };
      }
      pause = undefined;
      return muted ? { until: at + MUTE_CHECK_MS } : undefined;
    },
    configure(config: WorkspaceSettings | undefined): void {
      muted = config?.record === true;
      ceiling = config?.maxDailySpend;
      // A ceiling raised above what the day has spent, or taken away, lifts the pause it made.
      lift();
      // A ceiling the day has already spent through — a lowered one, or the file read as a person lowers it — stops
      // the work at this read, not at the next answer, and says so once.
      reachCeiling(now());
    },
    pool(usd: number | undefined): void {
      const at = now();
      roll(at);
      weekly = usd;
      lift();
      // A pool the week has already spent through stops the work now, as a lowered ceiling does.
      reachCeiling(at);
      // The usage a person sees changed with it, even when no spend did.
      store();
    },
    usage(): SpendUsage {
      const at = now();
      roll(at);
      return {
        usedUsd: round(state.weekUsd ?? 0),
        ...(weekly === undefined ? {} : { poolUsd: weekly }),
        resetAt: nextUtcMonday(at),
      };
    },
  };
}
