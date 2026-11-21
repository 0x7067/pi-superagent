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
    let settled = false;
    const waiting = reach.settled().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    write.resolve();
    await underway;
    await waiting;
    expect(settled).toBe(true);
    expect(writes).toEqual(["/home/user/voice/note.webm"]);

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
    const run = browser.run().catch((error: unknown) => (error as Error).message);
    failing.resolve();
    await reach.settled();
    expect(await run).toBe("Chrome hung");
  });
});
