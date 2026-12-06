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
  "conversation.stop",
] as const satisfies readonly ResultCommand["type"][];
const receiptTypes = new Set<ResultCommand["type"]>([...confirmedTypes, ...payloadTypes]);

type WithoutRequestId<Command> = Command extends ResultCommand ? Omit<Command, "requestId"> : never;
type UnsentCommand = WithoutRequestId<ResultCommand>;
export type ConfirmedCommand = WithoutRequestId<Extract<ResultCommand, { type: ConfirmedType }>>;
type PayloadCommand = Extract<UnsentCommand, { type: (typeof payloadTypes)[number] }>;
export type ReceiptCommand =
  | ConfirmedCommand
  | Exclude<PayloadCommand, { type: "fork.submit" }>
  | (Extract<PayloadCommand, { type: "fork.submit" }> & { readonly requestId?: string });
export type SendCommand = Exclude<UnsentCommand, ReceiptCommand>;
type LocalFailure = Pick<Extract<CommandResult, { ok: false }>, "ok" | "error"> & {
  readonly reason: "not-sent" | "disconnected" | "replaced";
};
type ReceiptType = ReceiptCommand["type"];
type WorkerReceipt<Type extends ReceiptType> = CommandResult & { readonly command: Type };
export type SocketReceipt<Type extends ReceiptType> = WorkerReceipt<Type> | LocalFailure;

const matchesCommand = <Type extends ReceiptType>(
  result: CommandResult,
  type: Type,
): result is WorkerReceipt<Type> => result.command === type;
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
    {
      readonly type: ReceiptType;
      readonly accept: (result: CommandResult) => boolean;
      readonly fail: (reason: LocalFailure["reason"]) => void;
    }
  >();

  constructor(send: (command: ResultCommand) => boolean) {
    this.#send = send;
  }

  send(command: SendCommand): Acknowledgement {
    return this.#send({ ...command, requestId: crypto.randomUUID() })
      ? { ok: true, error: "" }
      : disconnected();
  }

  async confirm(command: ConfirmedCommand): Promise<Acknowledgement> {
    const receipt = await this.request(command);
    return receipt.ok ? { ok: true, error: "" } : { ok: false, error: receipt.error.message };
  }

  request<Type extends ReceiptType>(
    command: ReceiptCommand & { readonly type: Type },
  ): Promise<SocketReceipt<Type>> {
    const type = command.type;
    // Only the newest Search query in this workspace needs its reply.
    if (type === "session.search") {
      for (const [requestId, pending] of this.#pending) {
        if (pending.type !== type) continue;
        this.#pending.delete(requestId);
        pending.fail("replaced");
      }
    }
    const requestId =
      ("requestId" in command ? command.requestId : undefined) ?? crypto.randomUUID();
    return new Promise((settle) => {
      const fail = (reason: LocalFailure["reason"]): void => settle(unavailable(reason));
      this.#pending.set(requestId, {
        type,
        accept: (result) => {
          if (!matchesCommand(result, type)) return false;
          settle(result);
          return true;
        },
        fail,
      });
      let sent = false;
      try {
        sent = this.#send({ ...command, requestId });
        if (!sent) fail("not-sent");
      } finally {
        if (!sent) this.#pending.delete(requestId);
      }
    });
  }

  receive(result: CommandResult): boolean {
    if (!receiptTypes.has(result.command)) return false;
    if (this.#pending.get(result.requestId)?.accept(result)) this.#pending.delete(result.requestId);
    return true;
  }

  drop(): void {
    for (const { fail } of this.#pending.values()) fail("disconnected");
    this.#pending.clear();
  }
}
