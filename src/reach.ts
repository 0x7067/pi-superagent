/**
 * What an open workspace reaches outside its own storage, its computer, its subagents' sandboxes and its browser, for
 * as long as it may: deleting the workspace stops every new call, and waits for the calls under way before it destroys
 * what they reach, so a late call cannot bring back a sandbox the deletion destroyed (Nimbus opens one on first use).
 */
export class OutsideReach {
  readonly #refuse: () => void;
  readonly #underway = new Set<Promise<unknown>>();

  /** `refuse` throws when no call may start any more. */
  constructor(refuse: () => void) {
    this.#refuse = refuse;
  }

  /** `target` as the workspace reaches it: each call, at any depth, asks `refuse` first, and is waited for by `settled`. */
  wrap<T extends object>(target: T): T {
    return new Proxy(target, {
      get: (object, key, receiver) => {
        const value: unknown = Reflect.get(object, key, receiver);
        if (typeof value === "function")
          return (...args: unknown[]) => {
            this.#refuse();
            const result: unknown = Reflect.apply(value, object, args);
            if (result instanceof Promise) {
              this.#underway.add(result);
              const done = () => this.#underway.delete(result);
              result.then(done, done);
            }
            return result;
          };
        return typeof value === "object" && value !== null ? this.wrap(value) : value;
      },
    });
  }

  /** Settles once every call under way now has, however it ended. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#underway]);
  }
}
