// A real Worker binding reaches this entry point at runtime. Make that dependency visible to Vitest's related selection.
import "../src/index.ts";

export { env } from "cloudflare:workers";
