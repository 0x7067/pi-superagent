import type { Authorization } from "../auth.ts";
import CONNECTOR from "./connector.mjs?raw";

/** Where the connector is served, under the devices path a device token reaches through Access. */
export const LAPTOP_CONNECTOR_PATH = "/api/devices/laptop.mjs";

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

/**
 * A machine's socket to its workspace (ADR 0003): a WebSocket a device token opens, so a person signs a machine in
 * once and can revoke it with the device. An Access sign-in or the admin token is not a machine's.
 */
export function laptopRoute(
  request: Request,
  authorization: Authorization,
  open: () => Promise<Response>,
): Promise<Response> | Response {
  if (request.method !== "GET")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return reply({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
  if (!authorization.ok || authorization.via !== "person")
    return reply({ error: "A laptop connects with a device token" }, 403);
  return open();
}

/** The connector's source, which the CLI saves and runs and the Mac app runs as it is. */
export function connectorScript(request: Request): Response {
  if (request.method !== "GET")
    return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
  return new Response(CONNECTOR, {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" },
  });
}
