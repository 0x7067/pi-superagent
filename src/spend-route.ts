/** The session's side of the weekly pool, as its Durable Object stub serves it. */
type SpendSession = {
  spendView(): Promise<unknown>;
  setSpendPool(input: {
    readonly usd: number | undefined;
    readonly by: string;
  }): Promise<{ readonly ok: boolean }>;
};

type Reply = (body: unknown, status: number, headers?: Record<string, string>) => Response;

/**
 * `GET`, `PUT {"usd": <dollars>}` and `DELETE` on a workspace's weekly pool of model spend: one handler for the
 * repository workspace's `/api/spend` and a person's workspace's `spend`, so both answer the same way.
 */
export async function spendRoute(
  method: string,
  body: () => Promise<string>,
  session: SpendSession,
  by: string,
  reply: Reply,
): Promise<Response> {
  if (method === "GET") return reply(await session.spendView(), 200);
  if (method === "DELETE") return reply(await session.setSpendPool({ usd: undefined, by }), 200);
  if (method !== "PUT")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, DELETE" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(await body());
  } catch {
    return reply({ error: "invalid JSON" }, 400);
  }
  const usd =
    typeof parsed === "object" && parsed !== null ? (parsed as { usd?: unknown }).usd : undefined;
  if (typeof usd !== "number") {
    return reply({ error: "the weekly pool needs `usd`, a number of US dollars" }, 400);
  }
  const result = await session.setSpendPool({ usd, by });
  return reply(result, result.ok ? 200 : 400);
}
