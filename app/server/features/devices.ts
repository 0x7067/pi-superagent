// The person's devices and device tokens, as the Worker mints, lists and revokes them.
//   GET /api/devices, DELETE /api/devices/<id>  the person's devices (src/device-routes.ts): an iPhone (the fixture's
//                                    token's device, `current` when a request carries it), a work laptop and the older
//                                    devices, each removed by its DELETE; GET /test/received/devices.revoke/<n> counts them.
//                                    Revoking the iPhone refuses the fixture's token, as POST /test/revoke-phone does.
//   POST /test/revoke-phone                 revokes the iPhone, the fixture's token's device, from elsewhere: the token is
//                                           refused from then on and its sockets close with 1008, as the Worker does.
//   POST /test/devices/release-mint        answers a token request held by the fixture’s "held" tokens mode.
import { cors, json, mode, received, sockets, type Feature } from "../core.ts";

// Each mint returns a distinct token so a test can tell an old one from a new one.
let minted = 0;
let releaseMint: (() => void) | undefined;

/** A device as the Worker's /api/devices lists it (src/devices.ts); `current` is the fixture's own token's device. */
type FixtureDevice = {
  readonly id: string;
  readonly label: string;
  readonly issuedAt?: number;
  readonly expiresAt: number;
  readonly lastUsedAt?: number;
  readonly older: boolean;
};
/**
 * The person's devices: a laptop, the phone that holds the fixture's token, and the older tokens issued before ids,
 * all used in November 2023. Each mint adds one, never used.
 */
const seededDevices = (): FixtureDevice[] => [
  {
    id: "dev_phone",
    label: "iPhone",
    issuedAt: 1_699_500_000_000,
    expiresAt: 1_707_276_000_000,
    lastUsedAt: 1_699_990_000_000,
    older: false,
  },
  {
    id: "dev_laptop",
    label: "Work laptop",
    issuedAt: 1_699_000_000_000,
    expiresAt: 1_706_776_000_000,
    lastUsedAt: 1_700_000_000_000,
    older: false,
  },
  {
    id: "older",
    label: "",
    expiresAt: 1_705_000_000_000,
    lastUsedAt: 1_699_800_000_000,
    older: true,
  },
];
let devices = seededDevices();
const PHONE_DEVICE = "dev_phone";
/** Whether the iPhone, the fixture's token's device, was revoked: its token is refused from then on. */
export let phoneRevoked = false;

/**
 * Revokes the fixture's token as the Worker does (src/device-routes.ts): every request carrying it is refused, and each
 * socket it opened closes with code 1008 and src/protocol.ts's DEVICE_SIGNED_OUT.
 */
function revokePhone() {
  phoneRevoked = true;
  devices = devices.filter((each) => each.id !== PHONE_DEVICE);
  for (const socket of sockets)
    if (socket.data.phone) socket.close(1008, "This device was signed out");
}

export const devicesFeature: Feature = {
  select() {
    devices = seededDevices();
    phoneRevoked = false;
    releaseMint = undefined;
  },
  open: [
    (request, { url }) => {
      // The iPhone revoked from another device: its token is refused and its sockets close, as the Worker does.
      if (url.pathname === "/test/revoke-phone" && request.method === "POST") {
        revokePhone();
        return json({ ok: true });
      }
      if (url.pathname === "/test/devices/release-mint" && request.method === "POST") {
        if (releaseMint === undefined) return json({ ok: false }, 409);
        releaseMint();
        releaseMint = undefined;
        return json({ ok: true });
      }
      return undefined;
    },
  ],
  account: [
    (request, { url }) => {
      if (url.pathname === "/api/tokens" && request.method === "POST") {
        if (mode.tokens === "disabled")
          return json({ error: "Device tokens are not enabled" }, 404);
        if (mode.tokens === "broken") return new Response("oops", { status: 500, headers: cors });
        if (mode.tokens === "forbidden")
          return json({ error: "Only a signed-in person can create a device token" }, 403);
        minted += 1;
        devices.unshift({
          id: `dev_minted_${minted}`,
          label: "",
          issuedAt: 1_700_000_000_000,
          expiresAt: 1_900_000_000_000,
          older: false,
        });
        const response = json({
          token: `pst_minted_${minted}`,
          id: `dev_minted_${minted}`,
          expiresAt: 1_900_000_000,
        });
        if (mode.tokens === "held") {
          received.set("devices.mint", (received.get("devices.mint") ?? 0) + 1);
          return new Promise<Response>((resolve) => {
            releaseMint = () => resolve(response);
          });
        }
        return response;
      }
      return undefined;
    },
    (request, { url, bearer }) => {
      // The person's devices, as the Worker lists and revokes them (src/device-routes.ts).
      const deviceRoute = /^\/api\/devices(?:\/([^/]+))?\/?$/u.exec(url.pathname);
      if (deviceRoute !== null) {
        if (mode.devices === "broken")
          return json({ error: "The device directory did not answer" }, 500);
        const listed = () =>
          json({
            devices: devices.map((each) => ({
              ...each,
              current: bearer && each.id === PHONE_DEVICE,
            })),
          });
        const id = deviceRoute[1];
        if (id === undefined && request.method === "GET") return listed();
        if (id !== undefined && request.method === "DELETE") {
          // Counted as GET /test/received/devices.revoke/<n> reads it: a cancelled confirmation sends nothing.
          received.set("devices.revoke", (received.get("devices.revoke") ?? 0) + 1);
          if (!devices.some((each) => each.id === decodeURIComponent(id)))
            return json({ error: "No such device" }, 404);
          if (decodeURIComponent(id) === PHONE_DEVICE) revokePhone();
          devices = devices.filter((each) => each.id !== decodeURIComponent(id));
          return listed();
        }
        return json({ error: "Method not allowed" }, 405);
      }
      return undefined;
    },
  ],
};
