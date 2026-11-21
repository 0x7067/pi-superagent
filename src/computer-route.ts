import type { ComputerAction, ComputerOutcome, ComputerView } from "./computer.ts";

/** The session's side of Settings → Computer, as its Durable Object stub serves it. */
type ComputerSession = {
  computerView(): Promise<ComputerView>;
  controlComputer(input: {
    readonly action: ComputerAction;
    readonly by: string;
  }): Promise<ComputerOutcome>;
};

type Reply = (body: unknown, status: number, headers?: HeadersInit) => Response;

/**
 * The workspace's computer as Settings → Computer manages it, at `machine` (`computer/` is its browser's take-over
 * page): `GET machine` reads its disk and whether a recovery or reset is running; `POST machine/recover` and
 * `POST machine/reset` run one (src/computer.ts). One handler for the single-repository Worker's `/api/machine`, an
 * instance's and a workspace's, so all three answer the same way. A second action while one runs is refused with 409.
 */
export async function computerRoute(
  method: string,
  action: string,
  session: ComputerSession,
  by: string,
  reply: Reply,
): Promise<Response> {
  if (action === "") {
    if (method !== "GET") return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
    return reply(await session.computerView(), 200);
  }
  if (action !== "recover" && action !== "reset") return reply({ error: "Not found" }, 404);
  if (method !== "POST") return reply({ error: "Method not allowed" }, 405, { Allow: "POST" });
  const outcome = await session.controlComputer({ action, by });
  return reply(outcome, outcome.ok ? 200 : outcome.busy === true ? 409 : 502);
}

/** `machine`, `machine/recover` and `machine/reset`: the action, or `undefined` for any other operation. */
export const computerAction = (operation: string): string | undefined =>
  operation === "machine"
    ? ""
    : operation.startsWith("machine/")
      ? operation.slice("machine/".length)
      : undefined;
