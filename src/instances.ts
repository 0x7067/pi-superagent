import { authorize, type AuthEnv, type Authorization } from "./auth.ts";

export type InstanceId = string & { readonly __brand: "InstanceId" };
export type InstanceOwner = string & { readonly __brand: "InstanceOwner" };

export type InstanceSummary = {
  readonly id: InstanceId;
  readonly createdAt: number;
};

export function isInstanceId(value: unknown): value is InstanceId {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}

function isOwnerSubject(value: string | undefined): value is InstanceOwner {
  return value !== undefined && value.length > 0 && value.length <= 256;
}

function ravnOwner(authorization: Authorization): InstanceOwner | undefined {
  if (!authorization.ok || authorization.via !== "access") return undefined;
  if (!/^[^@\s]+@ravn\.co$/iu.test(authorization.email ?? "")) return undefined;
  return isOwnerSubject(authorization.subject) ? authorization.subject : undefined;
}

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

type SharedEnv = AuthEnv & Pick<Env, "SESSION_INDEX">;

export async function sharedInstances(request: Request, env: SharedEnv): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const match = /^\/api\/instances\/([^/]+)\/?$/u.exec(path);
  const collection = path === "/api/instances" || path === "/api/instances/";
  if (!collection && match === null) return reply({ error: "Not found" }, 404);

  const authorization = await authorize(request, env);
  if (!authorization.ok) return reply({ error: authorization.reason }, 401);
  const owner = ravnOwner(authorization);
  if (owner === undefined) return reply({ error: "Sign in with your Ravn account" }, 403);

  const directory = env.SESSION_INDEX.getByName("instance-directory");
  if (collection) {
    if (request.method === "GET")
      return reply({ instances: await directory.listInstances(owner) }, 200);
    if (request.method !== "POST")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
    if (request.headers.get("Origin") !== url.origin)
      return reply({ error: "Cross-origin request" }, 403);
    const input: unknown = await request.json().catch(() => null);
    if (
      typeof input !== "object" ||
      input === null ||
      !("id" in input) ||
      !isInstanceId(input.id)
    ) {
      return reply({ error: "An instance ID is required" }, 400);
    }
    const instance = await directory.createInstance(owner, input.id, Date.now());
    return instance === undefined
      ? reply({ error: "Instance ID is unavailable" }, 409)
      : reply({ instance }, 200);
  }

  const id = match?.[1];
  const instance = isInstanceId(id) ? await directory.ownedInstance(owner, id) : undefined;
  if (instance === undefined) return reply({ error: "Not found" }, 404);
  if (request.method !== "GET")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  return reply({ instance }, 200);
}
