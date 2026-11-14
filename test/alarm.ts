import { runInDurableObject } from "cloudflare:test";

/**
 * The Session's alarm once it equals `expected`, starting the Session if it is not running; otherwise the alarm last
 * read, for the caller to assert on. The alarm is written by the Session after the work that changes it, so this polls.
 *
 * The wait ends on the condition. Its bound (about 20 s, under the 30 s test timeout) only decides when to give up: a
 * 2 s bound failed "clears the heartbeat alarm once a submitted turn settles" on a loaded machine, where the turn took
 * longer than that to settle.
 */
export async function alarmOnceSettled(
  stub: DurableObjectStub,
  expected: number | null,
): Promise<number | null> {
  let alarm: number | null = null;
  for (let attempt = 0; attempt < 2000; attempt++) {
    alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    if (alarm === expected) return alarm;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return alarm;
}
