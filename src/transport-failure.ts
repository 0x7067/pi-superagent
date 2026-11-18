/** Retry information that survives the sandbox's RPC boundary (custom Error properties do not). */
export type TemporaryFailure = {
  readonly message: string;
  readonly retryAfterMs?: number;
};

export class TemporaryTransportError extends Error {
  readonly failure: TemporaryFailure;
  constructor(failure: TemporaryFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

const temporaryStatus = (status: number): boolean =>
  status === 408 ||
  status === 429 ||
  status === 500 ||
  status === 502 ||
  status === 503 ||
  status === 504;

/** Only the transport decides from the HTTP response. An ordinary permission denial is not a rate limit. */
export function httpTemporary(response: Response, now: number): TemporaryFailure | undefined {
  const limit = response.headers.get("X-RateLimit-Remaining") === "0";
  const header = response.headers.get("Retry-After");
  if (!temporaryStatus(response.status) && !(response.status === 403 && (limit || header !== null)))
    return undefined;
  return waitForTransport(
    response.headers,
    `HTTP Error: ${response.status} ${response.statusText}`.trimEnd(),
    now,
  );
}

export function waitForTransport(headers: Headers, message: string, now: number): TemporaryFailure {
  const header = headers.get("Retry-After");
  const reset = headers.get("X-RateLimit-Reset");
  const retryAfter =
    header === null
      ? NaN
      : /^\d+$/.test(header)
        ? Number(header) * 1_000
        : Date.parse(header) - now;
  const resetAfter =
    headers.get("X-RateLimit-Remaining") === "0" && reset !== null && /^\d+$/.test(reset)
      ? Number(reset) * 1_000 - now
      : NaN;
  const delay = Math.max(
    Number.isFinite(retryAfter) ? retryAfter : 0,
    Number.isFinite(resetAfter) ? resetAfter : 0,
  );
  return {
    message,
    ...(delay > 0 ? { retryAfterMs: delay } : {}),
  };
}

/** Git's CLI (and sandbox deployments from before typed RPC) report an HTTP failure as a diagnostic. */
export function gitHttpTemporary(message: string): TemporaryTransportError | undefined {
  const match = /(?:HTTP Error: |The requested URL returned error: )([1-5]\d\d)\b/i.exec(message);
  return match !== null && temporaryStatus(Number(match[1]))
    ? new TemporaryTransportError({ message })
    : undefined;
}

export function temporaryFailure(error: unknown): TemporaryFailure | undefined {
  if (error instanceof TemporaryTransportError) return error.failure;
  // The workspace wraps some HTTP errors (notably push) in its own error with a cause.
  if (error instanceof Error && error.cause instanceof TemporaryTransportError)
    return error.cause.failure;
  // workerd marks lost RPC connections and overloads. The caller must reconcile an uncertain write.
  if (
    error instanceof Error &&
    (("retryable" in error && error.retryable === true) ||
      ("overloaded" in error && error.overloaded === true))
  )
    return { message: error.message };
  return undefined;
}
