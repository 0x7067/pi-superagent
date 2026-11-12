import { runInDurableObject } from "cloudflare:test";

/**
 * The Session's alarm once it equals `expected`, starting the Session if it is not running; otherwise the alarm last
 * read, for the caller to assert on. The alarm is written by the Session after the work that changes it, so this polls.
 */
export async function alarmOnceSettled(
  stub: DurableObjectStub,
  expected: number | null,
): Promise<number | null> {
  let alarm: number | null = null;
  for (let attempt = 0; attempt < 200; attempt++) {
    alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    if (alarm === expected) return alarm;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return alarm;
}
