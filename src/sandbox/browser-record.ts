/**
 * Teaching a task by demonstration (Grok Bot's "Teach a task",
 * https://docs.x.ai/grok-bot/skills-routines-and-automations#teach-a-workflow-by-demonstration): while a person works in
 * the workspace's browser, this records what they do as steps (the pages they open, what they click, type, choose and
 * submit) and a picture of each page they reach, for up to ten minutes. The bot then drafts a skill from the steps.
 *
 * It reads Chrome over its DevTools protocol, on one connection to the browser: the tab of the screen the person
 * demonstrates on, and every tab opened from it, is attached, gets a binding
 * (`Runtime.addBinding`) and a small script on every document (`Page.addScriptToEvaluateOnNewDocument`) that reports
 * the person's clicks, changes and submits to it. A typed value is kept, except in a password field or one whose name
 * says it holds a secret, whose value never leaves the page. Pictures are JPEGs of the page
 * (`Page.captureScreenshot`), taken once a page has loaded. No video, no new service: a model reads steps and a few
 * pictures, and a paid video model would read nothing more.
 */

/** A demonstration records for ten minutes at most, as Grok Bot's does. */
export const MAX_DEMONSTRATION_MS = 10 * 60_000;
/** The most steps and pictures one demonstration keeps. */
export const MAX_DEMONSTRATION_STEPS = 300;
export const MAX_DEMONSTRATION_FRAMES = 12;
/** How long after a page's address changes its picture is taken: long enough for it to draw. */
const FRAME_DELAY_MS = 1_500;

/** The element a step acted on, as the page described it. */
export type StepTarget = {
  readonly tag: string;
  readonly role?: string;
  /** What a person reads on it or beside it: its label, text or placeholder. */
  readonly label?: string;
  readonly name?: string;
  readonly id?: string;
  readonly type?: string;
  readonly href?: string;
};

export type DemonstrationStep =
  | { readonly kind: "page"; readonly at: number; readonly url: string; readonly title: string }
  | {
      readonly kind: "click" | "submit";
      readonly at: number;
      readonly url: string;
      readonly target: StepTarget;
    }
  | {
      readonly kind: "input";
      readonly at: number;
      readonly url: string;
      readonly target: StepTarget;
      /** What was typed or chosen; absent for a secret, which is never recorded. */
      readonly value?: string;
    }
  | {
      readonly kind: "key";
      readonly at: number;
      readonly url: string;
      readonly target: StepTarget;
      readonly key: string;
    };

/** A picture of a page as the demonstration reached it. */
export type DemonstrationFrame = {
  readonly at: number;
  readonly url: string;
  readonly jpeg: Uint8Array;
};

/** What a stopped demonstration hands the bot. */
export type Demonstration = {
  readonly startedAt: number;
  readonly endedAt: number;
  readonly steps: readonly DemonstrationStep[];
  readonly frames: readonly DemonstrationFrame[];
};

/**
 * Whether a field's name, id or autocomplete says it holds a secret: a password, a token, a card, a one-time code, or
 * a key or a PIN as a word of its own (`api_key`, `accessKey`, `x-api-key`, `pin`), not as letters of another word
 * (`keyword`). Read by the page's script and again by the host, whatever the page reports.
 */
const SECRET_WORDS =
  /pass|secret|token|otp|one-time|cvc|cvv|card|ssn|credential|apikey|cc-number|cc-csc/iu;
const SECRET_WORD = /(?:^|[^A-Za-z]|[a-z](?=[A-Z]))(?:key|Key|KEY|pin|Pin|PIN)(?![a-z])/u;
export const secretField = (words: string): boolean =>
  SECRET_WORDS.test(words) || SECRET_WORD.test(words);

/** The script every document of a recorded tab runs: it reports the person's actions to the binding. */
export const BINDING = "__piDemonstration";
export const PAGE_SCRIPT = `(() => {
  if (window.${BINDING}Installed) return;
  window.${BINDING}Installed = true;
  const report = (step) => { try { window.${BINDING}(JSON.stringify(step)); } catch {} };
  const text = (value) => (value || "").replace(/\\s+/g, " ").trim().slice(0, 80) || undefined;
  const secretWords = new RegExp(${JSON.stringify(SECRET_WORDS.source)}, ${JSON.stringify(SECRET_WORDS.flags)});
  const secretWord = new RegExp(${JSON.stringify(SECRET_WORD.source)}, ${JSON.stringify(SECRET_WORD.flags)});
  const secret = (el) => {
    const words = [el.name, el.id, el.autocomplete].join(" ");
    return el.type === "password" || secretWords.test(words) || secretWord.test(words);
  };
  const describe = (el) => {
    const button = el.tagName === "INPUT" && /^(submit|button|reset)$/i.test(el.type);
    return {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || undefined,
      label: text(el.getAttribute("aria-label")) || text(el.labels && el.labels[0] && el.labels[0].innerText) ||
        text(el.getAttribute("placeholder")) || text(el.getAttribute("title")) ||
        ((el.tagName === "INPUT" && !button) || el.tagName === "FORM" ? undefined : text(button ? el.value : el.innerText)),
      name: el.getAttribute("name") || undefined,
      id: el.id || undefined,
      type: el.getAttribute("type") || undefined,
      href: (el.tagName === "FORM" ? el.action : el.closest("a") && el.closest("a").href) || undefined,
    };
  };
  const target = (event) => event.target instanceof Element ? event.target : null;
  addEventListener("click", (event) => {
    const el = target(event);
    if (el === null) return;
    const acted = el.closest("a,button,input,select,textarea,label,summary,[role],[onclick]") || el;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(acted.tagName) && !/^(submit|button|reset|checkbox|radio)$/i.test(acted.type)) return;
    report({ kind: "click", target: describe(acted) });
  }, true);
  addEventListener("change", (event) => {
    const el = target(event);
    if (el === null || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
    const value = /^(checkbox|radio)$/i.test(el.type) ? String(el.checked) : String(el.value).slice(0, 200);
    report({ kind: "input", target: describe(el), ...(secret(el) ? {} : { value }) });
  }, true);
  addEventListener("submit", (event) => { const el = target(event); if (el) report({ kind: "submit", target: describe(el) }); }, true);
  addEventListener("keydown", (event) => {
    const el = target(event);
    if (el && event.key === "Enter" && el.tagName === "INPUT") report({ kind: "key", key: "Enter", target: describe(el) });
  }, true);
})();`;

/** Where the recorder keeps what it recorded, so a restart of its object loses none of it. */
export interface DemonstrationSink {
  step(step: DemonstrationStep): void;
  frame(frame: DemonstrationFrame): void;
  /** How many steps and frames are kept, so the caps hold across a reconnection. */
  counts(): { readonly steps: number; readonly frames: number };
}

/** A WebSocket as both workerd and the tests give one. */
export interface DevtoolsSocket {
  send(message: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
}

type Target = {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
  readonly title: string;
  /** The tab that opened this one, when a page did. */
  readonly openerId: string;
};

const decodeBase64 = (data: string): Uint8Array =>
  Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** One recording, on one DevTools connection. A connection that closes ends it; the sink keeps what it recorded. */
export class DemonstrationRecorder {
  readonly #socket: DevtoolsSocket;
  readonly #sink: DemonstrationSink;
  readonly #now: () => number;
  readonly #until: number;
  readonly #screen: (() => string | undefined) | undefined;
  /** Tabs found in the screen's window, though no recorded tab opened them: the person's own new tabs. */
  readonly #inWindow = new Set<string>();
  /** Tabs whose window was asked for, once each. */
  readonly #asked = new Set<string>();
  /** Tabs already open beside the screen whose page no step names yet: it is named with the first action there. */
  readonly #unnamed = new Set<string>();
  #next = 1;
  readonly #waiting = new Map<number, (message: unknown) => void>();
  /** Pages by target id, with the address their last step was recorded at. */
  readonly #pages = new Map<string, Target>();
  /** The DevTools session attached to each page. */
  readonly #sessions = new Map<string, string>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  #closed = false;
  /** Settles when the connection closes. */
  readonly closed: Promise<void>;

  constructor(
    socket: DevtoolsSocket,
    sink: DemonstrationSink,
    options: {
      readonly now: () => number;
      readonly until: number;
      /**
       * The tab of the screen the person demonstrates on: only it, and the tabs opened from a recorded one, are
       * recorded, so another bot working on its own screen meanwhile is not taken for the person. Every tab without it.
       */
      readonly screen?: () => string | undefined;
    },
  ) {
    this.#socket = socket;
    this.#sink = sink;
    this.#now = options.now;
    this.#until = options.until;
    this.#screen = options.screen;
    let ended = () => {};
    this.closed = new Promise((resolve) => (ended = resolve));
    socket.addEventListener("message", (event) => this.#message(event.data));
    const end = () => {
      this.#closed = true;
      for (const timer of this.#timers) clearTimeout(timer);
      for (const waiter of this.#waiting.values()) waiter({ error: { message: "closed" } });
      this.#waiting.clear();
      ended();
    };
    socket.addEventListener("close", end);
    socket.addEventListener("error", end);
  }

  /** Starts watching the tabs: the ones open now and every one opened later. */
  async start(): Promise<void> {
    await this.#call("Target.setDiscoverTargets", { discover: true });
  }

  /** A last picture of the page the person was on, then the connection closed. */
  async stop(): Promise<void> {
    const last = [...this.#pages.values()].at(-1);
    if (last !== undefined && !this.#closed) await this.#capture(last.targetId);
    this.close();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.close();
  }

  #call(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    if (this.#closed) return Promise.resolve(undefined);
    const id = this.#next++;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.#socket.send(
        JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
      );
    });
  }

  #recording(): boolean {
    return !this.#closed && this.#now() < this.#until;
  }

  #step(step: DemonstrationStep): void {
    if (!this.#recording() || this.#sink.counts().steps >= MAX_DEMONSTRATION_STEPS) return;
    this.#sink.step(step);
  }

  #message(data: unknown): void {
    let message: unknown;
    try {
      message = JSON.parse(
        typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer),
      );
    } catch {
      return;
    }
    const id = field(message, "id");
    if (typeof id === "number") {
      const waiter = this.#waiting.get(id);
      this.#waiting.delete(id);
      waiter?.(message);
      return;
    }
    const params = field(message, "params");
    switch (field(message, "method")) {
      case "Target.targetCreated":
      case "Target.targetInfoChanged":
        this.#target(field(params, "targetInfo"));
        return;
      case "Target.targetDestroyed":
        this.#pages.delete(text(field(params, "targetId")));
        return;
      case "Target.attachedToTarget": {
        const sessionId = text(field(params, "sessionId"));
        const targetId = text(field(field(params, "targetInfo"), "targetId"));
        if (sessionId === "" || targetId === "") return;
        this.#sessions.set(targetId, sessionId);
        void this.#instrument(sessionId);
        return;
      }
      case "Runtime.bindingCalled": {
        if (field(params, "name") !== BINDING) return;
        const sessionId = text(field(message, "sessionId"));
        const targetId = [...this.#sessions].find(([, each]) => each === sessionId)?.[0];
        const page = targetId === undefined ? undefined : this.#pages.get(targetId);
        if (page !== undefined && this.#unnamed.delete(page.targetId) && /^https?:/u.test(page.url))
          this.#step({ kind: "page", at: this.#now(), url: page.url, title: page.title });
        this.#action(text(field(params, "payload")), page?.url ?? "");
        return;
      }
    }
  }

  #target(info: unknown): void {
    const target: Target = {
      targetId: text(field(info, "targetId")),
      type: text(field(info, "type")),
      url: text(field(info, "url")),
      title: text(field(info, "title")),
      openerId: text(field(info, "openerId")),
    };
    if (target.type !== "page" || target.targetId === "") return;
    const known = this.#pages.get(target.targetId);
    // Looked at on every change until it is in scope: a screen opened again gets its id only once Chrome made it.
    if (
      known === undefined &&
      this.#screen !== undefined &&
      target.targetId !== this.#screen() &&
      !this.#pages.has(target.openerId) &&
      !this.#inWindow.has(target.targetId)
    ) {
      void this.#window(info, target.targetId);
      return;
    }
    this.#pages.delete(target.targetId);
    this.#pages.set(target.targetId, target);
    if (known === undefined)
      void this.#call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    // A page the person reached: a new address, not a title that changed on the same one.
    if (known?.url === target.url || !/^https?:/u.test(target.url)) return;
    this.#unnamed.delete(target.targetId);
    this.#step({ kind: "page", at: this.#now(), url: target.url, title: target.title });
    this.#later(() => void this.#capture(target.targetId, target.url), FRAME_DELAY_MS);
  }

  /**
   * Records a tab no recorded tab opened, as Chrome's own New Tab makes, when it is in the screen's window: the
   * person's, then, and not another bot's in a window of its own.
   */
  async #window(info: unknown, targetId: string): Promise<void> {
    const screen = this.#screen?.();
    if (screen === undefined || this.#asked.has(targetId)) return;
    this.#asked.add(targetId);
    const windowOf = async (id: string) =>
      field(
        field(await this.#call("Browser.getWindowForTarget", { targetId: id }), "result"),
        "windowId",
      );
    const [its, screens] = await Promise.all([windowOf(targetId), windowOf(screen)]);
    if (typeof its !== "number" || its !== screens) return;
    this.#inWindow.add(targetId);
    // Named once the person acts in it or it moves on: a tab already open beside the screen is no page they reached yet.
    const target = this.#pages.get(targetId);
    if (target !== undefined) return;
    this.#unnamed.add(targetId);
    this.#pages.set(targetId, {
      targetId,
      type: "page",
      url: text(field(info, "url")),
      title: text(field(info, "title")),
      openerId: text(field(info, "openerId")),
    });
    void this.#call("Target.attachToTarget", { targetId, flatten: true });
  }

  async #instrument(sessionId: string): Promise<void> {
    // A binding's calls are reported only while the Runtime domain is on, and a new document runs the script only
    // while the Page domain is (Chrome 158, measured).
    await this.#call("Runtime.enable", {}, sessionId);
    await this.#call("Page.enable", {}, sessionId);
    await this.#call("Runtime.addBinding", { name: BINDING }, sessionId);
    await this.#call("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT }, sessionId);
    // The document open now runs it too; the new-document script covers every later one.
    await this.#call("Runtime.evaluate", { expression: PAGE_SCRIPT }, sessionId);
  }

  #action(payload: string, url: string): void {
    let reported: unknown;
    try {
      reported = JSON.parse(payload);
    } catch {
      return;
    }
    const kind = field(reported, "kind");
    const raw = field(reported, "target");
    const target: StepTarget = {
      tag: text(field(raw, "tag")).slice(0, 20) || "element",
      ...Object.fromEntries(
        (["role", "label", "name", "id", "type", "href"] as const).flatMap((key) => {
          const value = field(raw, key);
          return typeof value === "string" && value !== "" ? [[key, value.slice(0, 300)]] : [];
        }),
      ),
    };
    const at = this.#now();
    if (kind === "click" || kind === "submit") this.#step({ kind, at, url, target });
    else if (kind === "input") {
      // The page withholds a secret's value; a password field's, or one whose name says it is a secret, is dropped here
      // too, whatever a page reports.
      const value =
        target.type?.toLowerCase() === "password" ||
        secretField([target.name, target.id].filter((word) => word !== undefined).join(" "))
          ? undefined
          : field(reported, "value");
      this.#step({
        kind,
        at,
        url,
        target,
        ...(typeof value === "string" ? { value: value.slice(0, 200) } : {}),
      });
    } else if (kind === "key")
      this.#step({ kind, at, url, target, key: text(field(reported, "key")).slice(0, 20) });
  }

  /** A picture of the tab, unless it has left `url` since: its picture is then the next page's. */
  async #capture(targetId: string, url?: string): Promise<void> {
    const sessionId = this.#sessions.get(targetId);
    const page = this.#pages.get(targetId);
    if (url !== undefined && page?.url !== url) return;
    if (
      sessionId === undefined ||
      page === undefined ||
      this.#sink.counts().frames >= MAX_DEMONSTRATION_FRAMES
    )
      return;
    if (this.#now() >= this.#until + FRAME_DELAY_MS) return;
    const answer = await this.#call(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 50, optimizeForSpeed: true },
      sessionId,
    );
    const data = field(field(answer, "result"), "data");
    if (typeof data !== "string") return;
    this.#sink.frame({ at: this.#now(), url: page.url, jpeg: decodeBase64(data) });
  }

  #later(work: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (!this.#closed) work();
    }, ms);
    this.#timers.add(timer);
  }
}
