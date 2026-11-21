import { type Authorization, personKeyId } from "./auth.ts";
import {
  deviceDirectory,
  devicePerson,
  OLDER_DEVICES,
  olderDevicesOf,
  type DeviceListing,
} from "./devices.ts";
import { workspaceDirectory } from "./session-index.ts";
import { repoSessionName, type WorkspaceOwner, workspaceSessionName } from "./workspaces.ts";

/**
 * A person's devices: the device tokens issued to them (src/devices.ts), as the app's Devices sheet lists them.
 *
 * - `GET /api/devices`: the devices that still sign in, newest first, each with its label, issue, expiry and last
 *   use; `current` marks the token the request carries (the older entry, for a token issued before ids). A token signed
 *   with an earlier `PERSON_TOKEN_SECRET` no longer signs in and is not listed. Tokens issued before tokens carried an id are one entry,
 *   `older`, while one of them was used and none is cut off.
 * - `DELETE /api/devices/<id>`: revokes that device: its token is refused from the next request on, and the sockets it
 *   holds open close. `DELETE /api/devices/older` refuses every token of the person's issued before ids. Answers the
 *   list after it; 404 for a device that is not the person's.
 * - `POST /api/devices/revoke-others`: revokes every device of the person's but the one asking, the older ones too.
 *
 * A signed-in person (Access or a device token) reaches their own devices only. The admin token names the person with
 * `?person=<email>`, and may revoke any device by its id without one.
 */
export const devicesRoute = /^\/api\/devices(?:\/([^/]+))?\/?$/u;

const reply = (body: unknown, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { ...headers, "Cache-Control": "no-store" } });

type DevicesEnv = Pick<Env, "SESSION_INDEX" | "SESSIONS" | "GITHUB_REPO" | "PERSON_TOKEN_SECRET">;

const listed = (devices: DeviceListing[]) => ({ devices });

/**
 * Closes the sockets the revoked tokens hold open, in every session such a token reaches: the repository's, and each
 * workspace of the person's. A device token reaches no shared instance, which only an Access sign-in opens.
 */
async function closeSockets(env: DevicesEnv, person: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const workspaces = await workspaceDirectory(env).listWorkspaces(person as WorkspaceOwner);
  const sessions = [
    ...(env.GITHUB_REPO === "" ? [] : [repoSessionName(env.GITHUB_REPO)]),
    ...workspaces.map(({ id }) => workspaceSessionName(id)),
  ];
  await Promise.allSettled(
    sessions.flatMap((name) => ids.map((id) => env.SESSIONS.getByName(name).closeDevice(id))),
  );
}

export async function devicesApi(
  request: Request,
  env: DevicesEnv,
  authorization: Extract<Authorization, { ok: true }>,
  id: string | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  // A revocation answers only this origin's own app: Access adds its assertion to another site's request too.
  if (
    authorization.via === "access" &&
    request.method !== "GET" &&
    request.headers.get("Origin") !== url.origin
  )
    return reply({ error: "Cross-origin request" }, 403);

  const admin = authorization.via === "token" || authorization.via === "off";
  const named = url.searchParams.get("person");
  if (!admin && named !== null)
    return reply({ error: "Only the admin token names another person" }, 403);
  const signedIn =
    authorization.email === undefined ? undefined : devicePerson(authorization.email);
  const person = admin ? (named === null ? undefined : devicePerson(named)) : signedIn;
  if (!admin && person === undefined)
    return reply({ error: "Only a signed-in person has devices" }, 403);
  // The device that asks: its token's id, or the older devices for a token issued before ids, which revoking them
  // signs out as well.
  const current =
    authorization.device ?? (authorization.via === "person" ? OLDER_DEVICES : undefined);
  const viewer = {
    key: await personKeyId(env.PERSON_TOKEN_SECRET),
    ...(current === undefined ? {} : { current }),
  };
  const directory = deviceDirectory(env);
  const now = Date.now();

  if (id === undefined) {
    if (request.method !== "GET")
      return reply({ error: "Method not allowed" }, 405, { Allow: "GET" });
    if (person === undefined) return reply({ error: "Name the person: ?person=<email>" }, 400);
    return reply(listed(await directory.listDevices(person, now, viewer)), 200);
  }

  if (id === "revoke-others") {
    if (request.method !== "POST")
      return reply({ error: "Method not allowed" }, 405, { Allow: "POST" });
    if (person === undefined) return reply({ error: "Name the person: ?person=<email>" }, 400);
    // A token issued before ids cannot be told from the person's other such tokens: asking from one signs it out too.
    const revoked = await directory.revokeOtherDevices(person, now, authorization.device);
    await closeSockets(env, person, [...revoked, olderDevicesOf(person)]);
    return reply(listed(await directory.listDevices(person, now, viewer)), 200);
  }

  if (request.method !== "DELETE")
    return reply({ error: "Method not allowed" }, 405, { Allow: "DELETE" });
  const revocation = await directory.revokeDevice(person, id, now, viewer);
  if (!revocation.found) return reply({ error: "No such device" }, 404);
  await closeSockets(env, revocation.person, [
    id === OLDER_DEVICES ? olderDevicesOf(revocation.person) : id,
  ]);
  return reply(listed(revocation.devices), 200);
}
