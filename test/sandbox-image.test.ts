/// <reference types="vite/client" />
import { expect, test } from "vitest";
import pin from "../app/EXACT_COMMIT?raw";
import dockerfile from "../sandbox/Dockerfile?raw";

// The sandbox image carries the Exact checkout the app builds with, so a worker's first app build takes seconds.
// scripts/exact-setup.mjs refuses a checkout at another commit: moving the pin means moving the image with it.
test("the sandbox image carries the Exact commit the app pins", () => {
  expect(/^ARG EXACT_COMMIT=([0-9a-f]{40})$/m.exec(dockerfile)?.[1]).toBe(pin.trim());
});
