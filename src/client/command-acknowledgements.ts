import type { CommandResult, PlainResultCommandType, ResultCommand } from "../protocol.ts";

const confirmedTypes = [
  "conversation.manage",
  "approval.decide",
  "schedule.test",
] as const satisfies readonly PlainResultCommandType[];

type ConfirmedType = (typeof confirmedTypes)[number];
const confirmed = new Set<ResultCommand["type"]>(confirmedTypes);

type WithoutRequestId<Command> = Command extends ResultCommand ? Omit<Command, "requestId"> : never;
export type UnsentCommand = WithoutRequestId<ResultCommand>;
export type ConfirmedCommand = WithoutRequestId<Extract<ResultCommand, { type: ConfirmedType }>>;
export type Acknowledgement = { readonly ok: boolean; readonly error: string };

export const disconnected = (): Acknowledgement => ({
  ok: false,
  error: "The session is not connected",
});

/** Simple socket commands either report that the frame left or wait for a matching Worker receipt. */
export class CommandAcknowledgements {
  readonly #send: (command: ResultCommand) => boolean;
  readonly #pending = new Map<
    string,
    { readonly type: ConfirmedType; readonly settle: (result: Acknowledgement) => void }
  >();

  constructor(send: (command: ResultCommand) => boolean) {
    this.#send = send;
  }

  send(command: UnsentCommand): Acknowledgement {
    return this.#send({ ...command, requestId: crypto.randomUUID() })
      ? { ok: true, error: "" }
      : disconnected();
  }

  confirm(command: ConfirmedCommand): Promise<Acknowledgement> {
    const requestId = crypto.randomUUID();
    return new Promise((settle) => {
      this.#pending.set(requestId, { type: command.type, settle });
      let sent = false;
      try {
        sent = this.#send({ ...command, requestId });
        if (!sent) settle(disconnected());
      } finally {
        if (!sent) this.#pending.delete(requestId);
      }
    });
  }

  receive(result: CommandResult): boolean {
    if (!confirmed.has(result.command)) return false;
    const pending = this.#pending.get(result.requestId);
    if (pending?.type === result.command) {
      this.#pending.delete(result.requestId);
      pending.settle(
        result.ok ? { ok: true, error: "" } : { ok: false, error: result.error.message },
      );
    }
    return true;
  }

  drop(): void {
    for (const { settle } of this.#pending.values()) settle(disconnected());
    this.#pending.clear();
  }
}
