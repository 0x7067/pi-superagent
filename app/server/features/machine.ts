// The workspace's computer: its disk, the person's connected machines, and a recovery or reset under way.
//   GET /api/machine, POST /api/machine/recover | reset  the workspace's computer (src/computer-route.ts): 2.4 GB of
//                                    10 GB used; s-machine-full opens 93% full; s-machine-busy opens with a reset
//                                    running, so every action answers 409 until /test/mode {"machine": ""} ends it.
//                                    A reset leaves 0.2 GB; s-machine-partial's names a skill it could not write back
//                                    and a command server that did not answer.
import { json, mode, received, type Feature } from "../core.ts";

/** The workspace's computer as the Worker answers /api/machine: its disk, and a reset under way in s-machine-busy. */
export const machine: { used: number; total: number; running: "" | "recover" | "reset" } = {
  used: 2_400_000_000,
  total: 10_000_000_000,
  running: "",
};

/** Two machines a person connected (src/laptop/connector.mjs), as their hellos named them. */
const LAPTOPS = [
  {
    name: "ada-mbp",
    os: "macOS 15.1 (arm64)",
    shell: "/bin/zsh",
    home: "/Users/ada",
    connectedAt: 1_700_000_000_000,
  },
  {
    name: "studio",
    os: "Linux 6.8.0 (x64)",
    shell: "/bin/bash",
    home: "/home/ada",
    connectedAt: 1_700_000_000_000,
  },
];

/** The Worker's /api/machine, from memory: a recovery ends two commands, a reset empties the disk. */
async function machineAnswer(request: Request, path: string): Promise<Response> {
  const action = path === "/api/machine" ? "" : path.slice("/api/machine/".length);
  if (action === "") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    // s-laptop-no-disk: the cloud computer does not answer, and the person's machines are connected all the same.
    if (mode.scenario === "s-laptop-no-disk")
      return json({ error: "The computer did not answer.", laptops: LAPTOPS });
    return json(
      machine.running === "reset"
        ? { running: "reset" }
        : {
            disk: { used: machine.used, total: machine.total },
            ...(machine.running === "" ? {} : { running: machine.running }),
            // s-laptop: the person's own machines connected now, as src/laptop/hub.ts lists them.
            laptops: mode.scenario === "s-laptop" ? LAPTOPS : [],
          },
    );
  }
  if (action !== "recover" && action !== "reset") return json({ error: "Not found" }, 404);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  // Counted as GET /test/received/machine.<action>/<n> reads it: a cancelled confirmation sends nothing.
  received.set(`machine.${action}`, (received.get(`machine.${action}`) ?? 0) + 1);
  if (machine.running !== "")
    return json(
      {
        ok: false,
        busy: true,
        error: `The computer's ${machine.running === "reset" ? "reset" : "recovery"} is still running; wait for it to finish`,
      },
      409,
    );
  if (action === "reset") {
    machine.used = 200_000_000;
    // s-machine-partial: the reset could not write one saved skill back, and one command server did not answer.
    return json(
      mode.scenario === "s-machine-partial"
        ? { ok: true, unrestored: ["weekly-summary"], serversDown: ["linear"] }
        : { ok: true },
    );
  }
  return json({ ok: true, ended: 2 });
}

export const machineFeature: Feature = {
  select() {
    machine.used = mode.scenario === "s-machine-full" ? 9_300_000_000 : 2_400_000_000;
    machine.running = mode.scenario === "s-machine-busy" ? "reset" : "";
  },
  api: [
    (request, { path: apiPath }) => {
      if (apiPath === "/api/machine" || apiPath.startsWith("/api/machine/"))
        return machineAnswer(request, apiPath);
      return undefined;
    },
  ],
};
