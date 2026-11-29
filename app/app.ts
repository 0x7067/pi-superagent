// Exact’s build settings, grants, and feature data sources.
import type { Answer, Sources } from "./app.contract.d.ts";
import { activitySources } from "./data/activity.ts";
import { appsSources } from "./data/apps.ts";
import { computerSources } from "./data/computer.ts";
import { configSources } from "./data/config.ts";
import { devicesSources } from "./data/devices.ts";
import { hooksSources } from "./data/hooks.ts";
import { imagesSources } from "./data/images.ts";
import { machineSources } from "./data/machine.ts";
import { workspacesSources } from "./data/workspaces.ts";
import { useOrigin } from "./data/http.ts";
import { sessionSources } from "./session.ts";

const origin = import.meta.env.FIXTURE_URL ?? "https://backend.invalid";
useOrigin(origin);
const socketGrant = import.meta.env.FIXTURE_SOCKET_URL ?? "wss://backend.invalid";
const BUILD: string = import.meta.env.APP_BUILD ?? "unnamed";
// The microphone records a voice note into app:/tmp, which the upload reads from disk (src/voice-route.ts). On a Mac the
// app starts the laptop connector under Node from the person's PATH (`connectLaptop`).
export const grants = `net.fetch ${origin}\nnet.websocket ${socketGrant}\nfs.read doc:/\nfs.read app:/tmp\nfs.write app:/tmp\nfs.read app:/data\nfs.write app:/data\ndevice.microphone purpose.microphone\nprocess.spawn path:node`;

const sources: Sources = {
  ...activitySources,
  ...workspacesSources,
  ...configSources,
  ...machineSources,
  ...hooksSources,
  ...computerSources,
  ...appsSources,
  ...devicesSources,
  ...imagesSources,
  ...sessionSources(origin, BUILD),
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
