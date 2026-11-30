import { errorMessage } from "@earendil-works/pi-durable";

type LogLevel = "log" | "error";
type LogDetails = Readonly<Record<string, unknown>> & { readonly message?: never };

/** One JSON console line, with a stable message and the context the caller already has. */
export function logEvent(message: string, details: LogDetails, level: LogLevel = "log"): void {
  console[level](JSON.stringify({ message, ...details }));
}

/** Failed operations keep the thrown message, and the caller decides what to do next. */
export function reportError(
  message: string,
  error: unknown,
  details: LogDetails = {},
  level: LogLevel = "error",
): void {
  logEvent(message, { ...details, error: errorMessage(error) }, level);
}
