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

/** How far ahead the Session's alarm is armed, in milliseconds; `null` when it holds none. */
export async function alarmAhead(stub: DurableObjectStub): Promise<number | null> {
  const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
  return alarm === null ? null : alarm - Date.now();
}

/**
 * The Session's alarm once it is armed more than `beyond` milliseconds ahead, read as `alarmAhead` reads it: the
 * deadline the supervisor's next look carries, rather than the earlier heartbeat a running turn holds. The alarm is
 * written after the work that changes it, so this polls.
 */
export async function alarmAheadOnce(
  stub: DurableObjectStub,
  beyond: number,
): Promise<number | null> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const ahead = await alarmAhead(stub);
    if (ahead !== null && ahead > beyond) return ahead;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return alarmAhead(stub);
}
