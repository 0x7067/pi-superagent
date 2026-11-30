import { hasTable } from "./directory-schema.ts";
import { logEvent, reportError } from "./worker-log.ts";

/** Marks a specific legacy instance for the directory's erasure alarm. */
const RETIRE_INSTANCE = "retire-instance:";

type RetiredInstanceHost = {
  readonly storage: Pick<DurableObjectStorage, "sql" | "transaction" | "put" | "list">;
  readonly erase: (id: string) => Promise<void>;
  readonly arm: (delay: number) => Promise<void>;
};

/** The remaining legacy instance records and the durable requests to erase only those selected. */
export class RetiredInstanceDirectory {
  readonly #host: RetiredInstanceHost;

  constructor(host: RetiredInstanceHost) {
    this.#host = host;
  }

  /** Queue erasure only for the legacy instances an operator explicitly selected. */
  async retireInstances(ids: readonly string[]): Promise<number> {
    return this.#host.storage.transaction(async () => {
      const available = new Set(this.instanceIds());
      const queued = [...new Set(ids)].filter((id) => available.has(id));
      if (queued.length === 0) return 0;
      await this.#host.arm(1000);
      await this.#host.storage.put(
        Object.fromEntries(queued.map((id) => [`${RETIRE_INSTANCE}${id}`, true])),
      );
      return queued.length;
    });
  }

  /** The ids of the retired shared instances still to be erased: what an operator's read across all sessions walks. */
  instanceIds(): string[] {
    if (!hasTable(this.#host.storage.sql, "instances")) return [];
    return this.#host.storage.sql
      .exec<{ id: string }>("SELECT id FROM instances ORDER BY created_at, id")
      .toArray()
      .map(({ id }) => id);
  }

  /** Whether the shared instance `id` is still to be erased: its session opens only for that. */
  instanceRetiring(id: string): boolean {
    return (
      hasTable(this.#host.storage.sql, "instances") &&
      this.#host.storage.sql.exec("SELECT 1 FROM instances WHERE id = ?", id).toArray().length === 1
    );
  }

  /** Erases each approved instance; false leaves an unsuccessful erasure queued for retry. */
  async retryDeletions(): Promise<boolean> {
    if (!hasTable(this.#host.storage.sql, "instances")) return true;
    const queued = await this.#host.storage.list({ prefix: RETIRE_INSTANCE });
    let done = true;
    for (const key of queued.keys()) {
      const id = key.slice(RETIRE_INSTANCE.length);
      try {
        const listed = this.instanceRetiring(id);
        if (listed) await this.#host.erase(id);
        const { storage } = this.#host;
        await storage.transaction(async (tx) => {
          if (listed) {
            if (hasTable(storage.sql, "instance_repositories"))
              storage.sql.exec("DELETE FROM instance_repositories WHERE id = ?", id);
            storage.sql.exec("DELETE FROM instances WHERE id = ?", id);
          }
          await tx.delete(key);
        });
        if (listed) logEvent("Erased a retired shared instance", { instance: id });
      } catch (error) {
        done = false;
        reportError("Erasing a retired shared instance failed; the directory tries again", error, {
          instance: id,
        });
      }
    }
    return done;
  }
}
