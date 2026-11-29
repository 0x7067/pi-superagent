import type { CommandResult, PlainResultCommandType, ResultCommand } from "../protocol.ts";

const confirmedTypes = [
  "conversation.manage",
  "approval.decide",
  "schedule.test",
] as const satisfies readonly PlainResultCommandType[];

type ConfirmedType = (typeof confirmedTypes)[number];
const payloadTypes = [
  "session.search",
  "approval.rules",
  "conversation.create",
  "fork.submit",
] as const satisfies readonly ResultCommand["type"][];
const receiptTypes = new Set<ResultCommand["type"]>([...confirmedTypes, ...payloadTypes]);

type WithoutRequestId<Command> = Command extends ResultCommand ? Omit<Command, "requestId"> : never;
export type UnsentCommand = WithoutRequestId<ResultCommand>;
export type ConfirmedCommand = WithoutRequestId<Extract<ResultCommand, { type: ConfirmedType }>>;
type ReceiptCommand =
  | ConfirmedCommand
  | Extract<UnsentCommand, { type: (typeof payloadTypes)[number] }>;
type LocalFailure = Pick<Extract<CommandResult, { ok: false }>, "ok" | "error"> & {
  readonly reason: "not-sent" | "disconnected" | "replaced";
};
export type SocketReceipt = CommandResult | LocalFailure;
export type Acknowledgement = { readonly ok: boolean; readonly error: string };

export const disconnected = (): Acknowledgement => ({
  ok: false,
  error: "The session is not connected",
});

const unavailable = (reason: LocalFailure["reason"]): LocalFailure => ({
  ok: false,
  reason,
  error: { code: "disconnected", message: disconnected().error },
});

/** Socket commands either report that the frame left or wait for a matching Worker receipt. */
export class CommandAcknowledgements {
  readonly #send: (command: ResultCommand) => boolean;
  readonly #pending = new Map<
    string,
    { readonly type: ReceiptCommand["type"]; readonly settle: (result: SocketReceipt) => void }
  >();

  constructor(send: (command: ResultCommand) => boolean) {
    this.#send = send;
  }

  send(command: UnsentCommand): Acknowledgement {
    return this.#send({ ...command, requestId: crypto.randomUUID() })
      ? { ok: true, error: "" }
      : disconnected();
  }

  async confirm(command: ConfirmedCommand): Promise<Acknowledgement> {
    const receipt = await this.request(command);
    return receipt.ok ? { ok: true, error: "" } : { ok: false, error: receipt.error.message };
  }

  request(
    command: ReceiptCommand,
    { replacePending = false }: { readonly replacePending?: boolean } = {},
  ): Promise<SocketReceipt> {
    if (replacePending) {
      for (const [requestId, pending] of this.#pending) {
        if (pending.type !== command.type) continue;
        this.#pending.delete(requestId);
        pending.settle(unavailable("replaced"));
      }
    }
    const requestId = crypto.randomUUID();
    return new Promise((settle) => {
      this.#pending.set(requestId, { type: command.type, settle });
      let sent = false;
      try {
        sent = this.#send({ ...command, requestId });
        if (!sent) settle(unavailable("not-sent"));
      } finally {
        if (!sent) this.#pending.delete(requestId);
      }
    });
  }

  receive(result: CommandResult): boolean {
    if (!receiptTypes.has(result.command)) return false;
    const pending = this.#pending.get(result.requestId);
    if (pending?.type === result.command) {
      this.#pending.delete(result.requestId);
      pending.settle(result);
    }
    return true;
  }

  drop(): void {
    for (const { settle } of this.#pending.values()) settle(unavailable("disconnected"));
    this.#pending.clear();
  }
}
