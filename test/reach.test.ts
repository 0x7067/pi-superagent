import { describe, expect, it } from "vitest";
import { OutsideReach } from "../src/reach.ts";

/** A promise this test settles itself. */
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/**
 * Whether `promise` is still pending after a hundred turns of the microtask queue: far more than an empty wait takes to
 * settle, with no clock involved.
 */
const pending = async (promise: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  for (let turn = 0; turn < 100; turn++) await Promise.resolve();
  return !done;
};

describe("what a workspace reaches outside itself while it is deleted", () => {
  it("waits for a call under way, then refuses every new one, at any depth", async () => {
    let erased = false;
    const reach = new OutsideReach(() => {
      if (erased) throw new Error("This workspace was deleted");
    });
    const write = deferred();
    const writes: string[] = [];
    const computer = reach.wrap({
      root: "/home/user",
      write: async (path: string) => {
        await write.promise;
        writes.push(path);
      },
      servers: { stop: async () => true },
    });

    // A voice note's write starts before the deletion and lands after it began.
    const underway = computer.write("/home/user/voice/note.webm");
    erased = true;
    // What the write had landed when the wait ended: the deletion destroys the computer only then.
    const waiting = reach.settled().then(() => [...writes]);
    expect(await pending(waiting)).toBe(true);
    write.resolve();
    expect(await waiting).toEqual(["/home/user/voice/note.webm"]);
    await underway;

    // Once the deletion began nothing new reaches the computer, a nested call included, and its fields still read.
    expect(() => computer.write("/home/user/late.txt")).toThrow("This workspace was deleted");
    expect(() => computer.servers.stop()).toThrow("This workspace was deleted");
    expect(computer.root).toBe("/home/user");
    expect(writes).toEqual(["/home/user/voice/note.webm"]);
  });

  it("settles after a call under way fails, as after one that succeeds", async () => {
    const reach = new OutsideReach(() => {});
    const failing = deferred();
    const browser = reach.wrap({
      run: async () => {
        await failing.promise;
        throw new Error("Chrome hung");
      },
    });
    let failed = false;
    const run = browser.run().catch((error: unknown) => {
      failed = true;
      return (error as Error).message;
    });
    const waiting = reach.settled().then(() => failed);
    expect(await pending(waiting)).toBe(true);
    failing.resolve();
    expect(await waiting).toBe(true);
    expect(await run).toBe("Chrome hung");
  });
});
