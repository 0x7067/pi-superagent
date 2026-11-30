// Settings → Devices: a new device token, and the person's devices.
import type { Result, Sources } from "../app.contract.d.ts";
import { authorized, origin } from "./http.ts";
import { textOf } from "../shared/record.ts";

const createToken = async (): Promise<Result<"createToken">> => {
  const generic = "Could not create a device token.";
  try {
    const response = await fetch(`${origin}/api/tokens`, { method: "POST", redirect: "error" });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const message =
        typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
      return {
        ok: false,
        token: "",
        error: typeof message === "string" && message !== "" ? message : generic,
      };
    }
    const token =
      typeof body === "object" && body !== null && "token" in body ? body.token : undefined;
    return typeof token === "string" && token !== ""
      ? { ok: true, token, error: "" }
      : { ok: false, token: "", error: generic };
  } catch {
    return { ok: false, token: "", error: generic };
  }
};

/** The person's devices as the Devices sheet lists them (src/device-routes.ts). */
type DevicesView = Result<"readDevices">;

const devicesOf = (body: unknown): DevicesView => {
  const listed =
    typeof body === "object" && body !== null && "devices" in body && Array.isArray(body.devices)
      ? (body.devices as unknown[])
      : [];
  const number = (value: unknown): number => (typeof value === "number" ? value : 0);
  return {
    ok: true,
    error: "",
    devices: listed.flatMap((each) => {
      if (typeof each !== "object" || each === null) return [];
      const device = each as Record<string, unknown>;
      if (typeof device.id !== "string" || device.id === "") return [];
      return [
        {
          id: device.id,
          label: typeof device.label === "string" ? device.label : "",
          issuedAt: number(device.issuedAt),
          expiresAt: number(device.expiresAt),
          lastUsedAt: number(device.lastUsedAt),
          current: device.current === true,
          older: device.older === true,
        },
      ];
    }),
  };
};

/** A devices call: the list it answers, or the Worker's reason in a person's words. */
const devicesCall = async (
  token: string,
  path: string,
  method: "GET" | "DELETE",
  failure: string,
): Promise<DevicesView> => {
  try {
    const response = await fetch(`${origin}/api/devices${path}`, {
      method,
      headers: authorized(token),
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok)
      return {
        ok: false,
        error: textOf((body as { error?: unknown })?.error) || failure,
        devices: [],
      };
    return devicesOf(body);
  } catch {
    return { ok: false, error: failure, devices: [] };
  }
};

export const devicesSources = {
  createToken: () => createToken(),
  readDevices: ([token]) => devicesCall(token, "", "GET", "Could not read your devices."),
  revokeDevice: ([token, id]) =>
    devicesCall(token, `/${encodeURIComponent(id)}`, "DELETE", "The device was not revoked."),
} satisfies Partial<Sources>;
